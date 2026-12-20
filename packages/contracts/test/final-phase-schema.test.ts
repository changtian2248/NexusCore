import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ERROR_AREAS,
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  IMPROVEMENT_LAYERS,
  IMPROVEMENT_PROPOSAL_STATUSES,
  NOTIFICATION_STATUSES,
  SESSION_MEMORY_MODES,
  sessionMemoryAccess,
  agentActivateResponseSchema,
  agentDeriveResponseSchema,
  agentInheritanceSchema,
  createImprovementProposalBodySchema,
  deriveAgentBodySchema,
  freshEyesListResponseSchema,
  improvementProposalListQuerySchema,
  improvementProposalListResponseSchema,
  improvementProposalResponseSchema,
  improvementProposalSchema,
  memoryExportSchema,
  memoryImportBodySchema,
  memoryImportResponseSchema,
  memoryRuleProposalListResponseSchema,
  memoryRuleProposalResponseSchema,
  memoryScopeGrantsResponseSchema,
  missionInsightsResponseSchema,
  missionInsightsSchema,
  notificationListQuerySchema,
  notificationListResponseSchema,
  notificationReadAllResponseSchema,
  notificationReadResponseSchema,
  notificationStatusSchema,
  notificationViewSchema,
  patchSessionMemorySettingsBodySchema,
  respondImprovementProposalBodySchema,
  respondMemoryRuleProposalBodySchema,
  reviewFindingsResponseSchema,
  sessionMemoryModeSchema,
  sessionMemorySettingsResponseSchema,
  sessionMemorySettingsSchema,
} from "../src/index.js";

const NOW = "2026-12-20T00:00:00.000Z";

/** 统一用 safeParse(unknown) 判定，避免测试因入参类型推断产生噪声。 */
type Checkable = { safeParse: (value: unknown) => { success: boolean } };
const ok = (schema: Checkable, value: unknown): boolean => schema.safeParse(value).success;

const notification = {
  id: "nt1",
  mission_id: "m1",
  kind: "decision_required",
  target: "mission:m1",
  payload: { decision_id: "d1" },
  status: "sent",
  attempts: 1,
  created_at: NOW,
  updated_at: NOW,
  sent_at: NOW,
};

const scope = {
  id: "s1",
  kind: "project",
  owner: "u1",
  name: "项目记忆",
  access_policy: "owner_only",
  created_at: NOW,
  updated_at: NOW,
};

const memoryEntry = {
  id: "e1",
  scope_id: "s1",
  type: "project",
  title: "记忆条目",
  summary: "摘要",
  body_md: "正文内容",
  status: "active",
  revision: 1,
  tags: ["a"],
  source_refs: [],
  confidence: 0.8,
  verified_at: null,
  expires_at: null,
  created_at: NOW,
  updated_at: NOW,
};

const ruleProposal = {
  id: "rp1",
  scope_id: "s1",
  title: "规则提案",
  rationale: "原因",
  proposed_rule: "规则正文",
  source_entry_ids: ["e1"],
  status: "pending_approval",
  created_at: NOW,
};

const scopeGrant = {
  id: "gr1",
  scope_id: "s1",
  principal_kind: "agent",
  principal_id: "a2",
  can_read: true,
  can_write: false,
  can_forget: false,
  created_at: NOW,
};

const reviewRun = {
  id: "rr1",
  mission_id: "m1",
  cycle_id: null,
  reviewer_agent_id: null,
  reviewer_session_id: null,
  harness_id: "mock",
  model: null,
  status: "completed",
  isolation: {
    fresh_session: true,
    memory_injection: "none",
    history_passed: false,
    resume_disabled: true,
    harness_auto_memory: "isolated",
    project_instructions: "isolated",
    degradation_labels: [],
    notes: null,
  },
  report_artifact_id: null,
  report_summary: "无重大问题",
  started_at: NOW,
  ended_at: NOW,
  created_at: NOW,
};

const reviewFinding = {
  id: "rf1",
  review_run_id: "rr1",
  mission_id: "m1",
  finding_no: 1,
  title: "审查发现",
  category: "correctness",
  severity: "medium",
  observation: "观察到的问题",
  evidence: null,
  impact: null,
  suggestion: null,
  estimated_cost: null,
  confidence: 0.7,
  disposition: "unreviewed",
  disposition_reason: null,
  created_at: NOW,
  updated_at: NOW,
};

const agent = {
  id: "a1",
  mission_id: "m1",
  role: "member",
  name: "派生成员",
  status: "suspended",
  behavior_tendency: "independent_partner",
  memory_scope: "agent",
  current_binding_id: null,
  created_at: NOW,
  updated_at: NOW,
};

const inheritance = {
  id: "inh1",
  source_agent_id: "a1",
  target_agent_id: "a2",
  mission_id: "m1",
  inherited_entry_ids: ["e1", "e2"],
  note: "继承两条经验",
  created_at: NOW,
};

const proposalView = {
  id: "ip1",
  mission_id: "m1",
  agent_id: null,
  layer: "skill",
  title: "改进技能",
  rationale: "补充步骤",
  proposal: { steps: ["a", "b"] },
  status: "pending_approval",
  reviewed_by: null,
  reviewed_at: null,
  review_note: null,
  created_at: NOW,
  updated_at: NOW,
};

const insights = {
  mission_id: "m1",
  generated_at: NOW,
  cycles: { total: 4, completed: 2, failed: 1, cancelled: 0, interrupted: 0, running: 1 },
  tasks: { total: 6, succeeded: 3, failed: 1, running: 1, ready: 1, blocked: 0 },
  budget: {
    used_tokens: 1000,
    reserved_tokens: 200,
    unknown_usage_tokens: 0,
    hard_limit_tokens: 10000,
    available_tokens: 8800,
  },
  memory_entries_count: 3,
  review_runs_count: 1,
  review_findings_count: 2,
  pending_decisions_count: 0,
  last_cycle_summary: "最近一轮正常",
};

describe("CT5 通知契约", () => {
  it("1. notificationView 合法样本通过，缺字段/未知字段/负 attempts/非法 status 拒绝", () => {
    assert.deepEqual([...NOTIFICATION_STATUSES], ["pending", "sent", "read", "failed"]);
    assert.equal(ok(notificationViewSchema, notification), true);
    assert.equal(
      ok(notificationViewSchema, { ...notification, mission_id: null, sent_at: null, payload: {} }),
      true,
    );
    assert.equal(ok(notificationViewSchema, { ...notification, status: "pending", attempts: 0 }), true);
    for (const status of NOTIFICATION_STATUSES) {
      assert.equal(ok(notificationStatusSchema, status), true);
      assert.equal(ok(notificationViewSchema, { ...notification, status }), true);
    }
    for (const key of Object.keys(notification)) {
      const partial: Record<string, unknown> = { ...notification };
      delete partial[key];
      assert.equal(ok(notificationViewSchema, partial), false, `缺少 ${key} 应拒绝`);
    }
    assert.equal(ok(notificationViewSchema, { ...notification, extra: true }), false);
    assert.equal(ok(notificationViewSchema, { ...notification, attempts: -1 }), false);
    assert.equal(ok(notificationViewSchema, { ...notification, attempts: 1.5 }), false);
    assert.equal(ok(notificationViewSchema, { ...notification, status: "delivered" }), false);
    assert.equal(ok(notificationViewSchema, { ...notification, payload: "text" }), false);
  });

  it("2. notificationListQuery 默认 limit 50、unread 枚举合法通过非法拒绝", () => {
    const def = notificationListQuerySchema.safeParse({});
    assert.ok(def.success);
    assert.equal(def.data.limit, 50);

    for (const unread of ["1", "0", "true", "false"]) {
      assert.equal(ok(notificationListQuerySchema, { unread }), true);
    }
    assert.equal(ok(notificationListQuerySchema, { unread: "yes" }), false);
    assert.equal(ok(notificationListQuerySchema, { unread: true }), false);

    const coerced = notificationListQuerySchema.safeParse({ limit: "20", mission_id: "m1" });
    assert.ok(coerced.success);
    assert.equal(coerced.data.limit, 20);
    assert.equal(ok(notificationListQuerySchema, { limit: 1 }), true);
    assert.equal(ok(notificationListQuerySchema, { limit: 200 }), true);
    assert.equal(ok(notificationListQuerySchema, { limit: 0 }), false);
    assert.equal(ok(notificationListQuerySchema, { limit: 201 }), false);
    assert.equal(ok(notificationListQuerySchema, { mission_id: "" }), false);
    assert.equal(ok(notificationListQuerySchema, { extra: 1 }), false);
  });

  it("3. notification list/read/readAll 响应合法对象通过、未知字段拒绝", () => {
    assert.equal(ok(notificationListResponseSchema, { notifications: [notification], unread_count: 1 }), true);
    assert.equal(ok(notificationListResponseSchema, { notifications: [], unread_count: 0 }), true);
    assert.equal(
      ok(notificationListResponseSchema, { notifications: [notification], unread_count: -1 }),
      false,
    );
    assert.equal(
      ok(notificationListResponseSchema, { notifications: [notification], unread_count: 1, extra: 1 }),
      false,
    );

    assert.equal(ok(notificationReadResponseSchema, { notification: { ...notification, status: "read" } }), true);
    assert.equal(ok(notificationReadResponseSchema, { notification, extra: 1 }), false);
    assert.equal(ok(notificationReadResponseSchema, { notification: { ...notification, attempts: -1 } }), false);

    assert.equal(ok(notificationReadAllResponseSchema, { updated: 2 }), true);
    assert.equal(ok(notificationReadAllResponseSchema, { updated: 0 }), true);
    assert.equal(ok(notificationReadAllResponseSchema, { updated: -1 }), false);
    assert.equal(ok(notificationReadAllResponseSchema, { updated: 1, extra: 1 }), false);
  });
});

describe("CT5 会话记忆设置契约", () => {
  it("4. sessionMemorySettings 合法样本通过，非法 mode 与未知字段拒绝", () => {
    assert.deepEqual([...SESSION_MEMORY_MODES], ["default", "no_read", "read_only", "disabled"]);
    // C9：「不读取」和「不生成」是两回事，别再让一个模式顶两个名字。
    assert.deepEqual(sessionMemoryAccess("no_read"), { read: false, write: true, forget: false });
    assert.deepEqual(sessionMemoryAccess("read_only"), { read: true, write: false, forget: false });
    assert.deepEqual(sessionMemoryAccess("disabled"), { read: false, write: false, forget: false });
    const settings = { session_id: "se1", mode: "read_only", extract_enabled: false, updated_at: NOW };
    assert.equal(ok(sessionMemorySettingsSchema, settings), true);
    for (const mode of SESSION_MEMORY_MODES) {
      assert.equal(ok(sessionMemoryModeSchema, mode), true);
      assert.equal(ok(sessionMemorySettingsSchema, { ...settings, mode }), true);
    }
    assert.equal(ok(sessionMemorySettingsSchema, { ...settings, mode: "none" }), false);
    assert.equal(ok(sessionMemorySettingsSchema, { ...settings, extra: true }), false);
    assert.equal(
      ok(sessionMemorySettingsSchema, { session_id: "se1", mode: "default", extract_enabled: true }),
      false,
    );
    assert.equal(ok(sessionMemorySettingsResponseSchema, { settings }), true);
    assert.equal(ok(sessionMemorySettingsResponseSchema, { settings, extra: true }), false);
    assert.equal(ok(sessionMemorySettingsResponseSchema, {}), false);
  });

  it("5. patchSessionMemorySettings 仅 mode / 仅 extract_enabled 通过，空对象与非法 mode 拒绝", () => {
    assert.equal(ok(patchSessionMemorySettingsBodySchema, { mode: "disabled" }), true);
    assert.equal(ok(patchSessionMemorySettingsBodySchema, { extract_enabled: false }), true);
    assert.equal(ok(patchSessionMemorySettingsBodySchema, { private: true }), true);
    assert.equal(ok(patchSessionMemorySettingsBodySchema, { mode: "default", extract_enabled: true }), true);
    assert.equal(ok(patchSessionMemorySettingsBodySchema, {}), false);
    assert.equal(ok(patchSessionMemorySettingsBodySchema, { mode: "readonly" }), false);
    assert.equal(ok(patchSessionMemorySettingsBodySchema, { mode: "read_only", extra: 1 }), false);
    assert.equal(ok(patchSessionMemorySettingsBodySchema, { extract_enabled: "yes" }), false);
  });
});

describe("CT5 记忆导出导入与规则提案契约", () => {
  it("6. memoryExport 合法样本（空 entries / 1 条）通过，schema_version 非 1 与未知字段拒绝", () => {
    const empty = { schema_version: 1, exported_at: NOW, scope, entries: [] };
    assert.equal(ok(memoryExportSchema, empty), true);
    assert.equal(ok(memoryExportSchema, { ...empty, entries: [memoryEntry] }), true);
    assert.equal(ok(memoryExportSchema, { ...empty, schema_version: 2 }), false);
    assert.equal(ok(memoryExportSchema, { ...empty, schema_version: "1" }), false);
    assert.equal(ok(memoryExportSchema, { ...empty, extra: true }), false);
    assert.equal(ok(memoryExportSchema, { schema_version: 1, exported_at: NOW, entries: [] }), false);
    assert.equal(ok(memoryExportSchema, { ...empty, entries: [{ ...memoryEntry, extra: 1 }] }), false);
  });

  it("7. memoryImportBody 允许条目 scope 与目标不同，entries>500 与缺 target_scope_id 拒绝", () => {
    const importEntry = {
      scope_id: "scope-other",
      type: "project",
      title: "导入条目",
      body_md: "正文",
      idempotency_key: "k1",
    };
    const single = { target_scope_id: "scope-target", entries: [importEntry] };
    assert.equal(ok(memoryImportBodySchema, single), true);
    const parsed = memoryImportBodySchema.safeParse(single);
    assert.ok(parsed.success);
    assert.equal(parsed.data.entries[0]?.scope_id, "scope-other");
    assert.equal(parsed.data.entries[0]?.summary, "");
    assert.deepEqual(parsed.data.entries[0]?.tags, []);
    assert.equal(parsed.data.entries[0]?.idempotency_key, "k1");

    assert.equal(ok(memoryImportBodySchema, { target_scope_id: "scope-target", entries: [] }), true);
    const entries500 = Array.from({ length: 500 }, () => importEntry);
    assert.equal(ok(memoryImportBodySchema, { target_scope_id: "scope-target", entries: entries500 }), true);
    const entries501 = Array.from({ length: 501 }, () => importEntry);
    assert.equal(ok(memoryImportBodySchema, { target_scope_id: "scope-target", entries: entries501 }), false);
    assert.equal(ok(memoryImportBodySchema, { entries: [] }), false);
    assert.equal(ok(memoryImportBodySchema, { target_scope_id: "", entries: [] }), false);
    assert.equal(ok(memoryImportBodySchema, { ...single, extra: 1 }), false);
    assert.equal(
      ok(memoryImportBodySchema, { target_scope_id: "scope-target", entries: [{ ...importEntry, extra: 1 }] }),
      false,
    );
  });

  it("8. memoryImportResponse / ruleProposalResponse / List / grantsResponse 通过并拒绝未知字段", () => {
    assert.equal(ok(memoryImportResponseSchema, { created: 1, updated: 0, skipped: 1, entries: [memoryEntry] }), true);
    assert.equal(ok(memoryImportResponseSchema, { created: 0, updated: 0, skipped: 0, entries: [] }), true);
    assert.equal(ok(memoryImportResponseSchema, { created: -1, updated: 0, skipped: 0, entries: [] }), false);
    assert.equal(
      ok(memoryImportResponseSchema, { created: 0, updated: 0, skipped: 0, entries: [], extra: 1 }),
      false,
    );

    assert.equal(ok(respondMemoryRuleProposalBodySchema, { decision: "approve" }), true);
    assert.equal(ok(respondMemoryRuleProposalBodySchema, { decision: "reject" }), true);
    assert.equal(ok(respondMemoryRuleProposalBodySchema, { decision: "maybe" }), false);
    assert.equal(ok(respondMemoryRuleProposalBodySchema, { decision: "approve", extra: 1 }), false);

    assert.equal(ok(memoryRuleProposalResponseSchema, { proposal: ruleProposal }), true);
    assert.equal(ok(memoryRuleProposalResponseSchema, { proposal: ruleProposal, extra: 1 }), false);

    assert.equal(ok(memoryRuleProposalListResponseSchema, { proposals: [ruleProposal] }), true);
    assert.equal(ok(memoryRuleProposalListResponseSchema, { proposals: [] }), true);
    assert.equal(ok(memoryRuleProposalListResponseSchema, { proposals: [], extra: 1 }), false);

    assert.equal(ok(memoryScopeGrantsResponseSchema, { grants: [scopeGrant] }), true);
    assert.equal(ok(memoryScopeGrantsResponseSchema, { grants: [] }), true);
    assert.equal(ok(memoryScopeGrantsResponseSchema, { grants: [], extra: 1 }), false);
  });

  it("9. freshEyesListResponse / reviewFindingsResponse 通过并拒绝未知字段", () => {
    assert.equal(ok(freshEyesListResponseSchema, { review_runs: [reviewRun] }), true);
    assert.equal(ok(freshEyesListResponseSchema, { review_runs: [] }), true);
    assert.equal(ok(freshEyesListResponseSchema, { review_runs: [], extra: 1 }), false);
    assert.equal(ok(freshEyesListResponseSchema, { review_runs: [{ ...reviewRun, status: "unknown" }] }), false);

    assert.equal(ok(reviewFindingsResponseSchema, { findings: [reviewFinding] }), true);
    assert.equal(ok(reviewFindingsResponseSchema, { findings: [] }), true);
    assert.equal(ok(reviewFindingsResponseSchema, { findings: [], extra: 1 }), false);
    assert.equal(ok(reviewFindingsResponseSchema, { findings: [{ ...reviewFinding, severity: "fatal" }] }), false);
  });
});

describe("CT6 Agent 派生与显式继承契约", () => {
  it("10. agentInheritance 合法样本通过；deriveAgentBody 默认空继承列表并拒绝越界", () => {
    assert.equal(ok(agentInheritanceSchema, inheritance), true);
    assert.equal(
      ok(agentInheritanceSchema, { ...inheritance, mission_id: null, note: null, inherited_entry_ids: [] }),
      true,
    );
    assert.equal(ok(agentInheritanceSchema, { ...inheritance, extra: 1 }), false);
    assert.equal(ok(agentInheritanceSchema, { id: "inh1", source_agent_id: "a1", target_agent_id: "a2" }), false);

    const minimal = { mission_id: "m1", name: "派生成员" };
    const parsed = deriveAgentBodySchema.safeParse(minimal);
    assert.ok(parsed.success);
    assert.deepEqual(parsed.data.inherit_entry_ids, []);
    assert.equal(parsed.data.behavior_tendency, undefined);
    assert.equal(parsed.data.memory_scope, undefined);
    assert.equal(parsed.data.note, undefined);

    const full = {
      ...minimal,
      behavior_tendency: "critical_expert",
      memory_scope: "agent",
      inherit_entry_ids: ["e1"],
      note: "显式继承",
    };
    assert.equal(ok(deriveAgentBodySchema, full), true);
    const ids101 = Array.from({ length: 101 }, (_, i) => `e${i}`);
    assert.equal(ok(deriveAgentBodySchema, { ...minimal, inherit_entry_ids: ids101 }), false);
    assert.equal(ok(deriveAgentBodySchema, { ...minimal, inherit_entry_ids: [""] }), false);
    assert.equal(ok(deriveAgentBodySchema, { ...minimal, behavior_tendency: "unknown" }), false);
    assert.equal(ok(deriveAgentBodySchema, { ...minimal, memory_scope: "team" }), false);
    assert.equal(ok(deriveAgentBodySchema, { ...minimal, name: "x".repeat(81) }), false);
    assert.equal(ok(deriveAgentBodySchema, { ...minimal, note: "x".repeat(501) }), false);
    assert.equal(ok(deriveAgentBodySchema, { ...minimal, extra: 1 }), false);
    assert.equal(ok(deriveAgentBodySchema, { name: "派生成员" }), false);
  });

  it("11. agentDeriveResponse（suspended）/ agentActivateResponse（active）通过并拒绝未知字段", () => {
    assert.equal(ok(agentDeriveResponseSchema, { agent, inheritance }), true);
    assert.equal(ok(agentDeriveResponseSchema, { agent, inheritance, extra: 1 }), false);
    assert.equal(ok(agentDeriveResponseSchema, { agent }), false);
    assert.equal(ok(agentDeriveResponseSchema, { agent: { ...agent, status: "unknown" }, inheritance }), false);

    assert.equal(ok(agentActivateResponseSchema, { agent: { ...agent, status: "active" } }), true);
    assert.equal(ok(agentActivateResponseSchema, { agent: { ...agent, status: "suspended" } }), true);
    assert.equal(ok(agentActivateResponseSchema, { agent: { ...agent, status: "active" }, extra: 1 }), false);
    assert.equal(ok(agentActivateResponseSchema, { agent: { ...agent, name: "" } }), false);
    assert.equal(ok(agentActivateResponseSchema, {}), false);
  });
});

describe("CT6 自我改进提案契约", () => {
  it("12. improvementProposal 合法样本通过，非法 layer/status/缺字段/未知字段拒绝", () => {
    assert.deepEqual([...IMPROVEMENT_LAYERS], ["skill", "workflow", "plugin", "system"]);
    assert.deepEqual([...IMPROVEMENT_PROPOSAL_STATUSES], ["pending_approval", "approved", "rejected"]);
    assert.equal(ok(improvementProposalSchema, proposalView), true);
    assert.equal(
      ok(improvementProposalSchema, {
        ...proposalView,
        mission_id: null,
        agent_id: "a1",
        status: "approved",
        reviewed_by: "owner",
        reviewed_at: NOW,
        review_note: "同意",
      }),
      true,
    );
    assert.equal(ok(improvementProposalSchema, { ...proposalView, layer: "memory" }), false);
    assert.equal(ok(improvementProposalSchema, { ...proposalView, status: "applied" }), false);
    assert.equal(ok(improvementProposalSchema, { ...proposalView, extra: 1 }), false);
    for (const key of Object.keys(proposalView)) {
      const partial: Record<string, unknown> = { ...proposalView };
      delete partial[key];
      assert.equal(ok(improvementProposalSchema, partial), false, `缺少 ${key} 应拒绝`);
    }
  });

  it("13. createImprovementProposalBody 合法样本通过，缺字段/非对象 proposal/>64KB/layer 非法拒绝", () => {
    const base = {
      layer: "skill",
      title: "改进技能",
      rationale: "说明原因",
      proposal: { steps: ["a"] },
    };
    assert.equal(ok(createImprovementProposalBodySchema, base), true);
    assert.equal(ok(createImprovementProposalBodySchema, { ...base, proposal: {} }), true);
    assert.equal(ok(createImprovementProposalBodySchema, { ...base, mission_id: "m1", agent_id: "a1" }), true);
    assert.equal(ok(createImprovementProposalBodySchema, { ...base, mission_id: null, agent_id: null }), true);
    for (const key of ["layer", "title", "rationale", "proposal"]) {
      const partial: Record<string, unknown> = { ...base };
      delete partial[key];
      assert.equal(ok(createImprovementProposalBodySchema, partial), false, `缺少 ${key} 应拒绝`);
    }
    assert.equal(ok(createImprovementProposalBodySchema, { ...base, proposal: "not-object" }), false);
    assert.equal(ok(createImprovementProposalBodySchema, { ...base, proposal: 42 }), false);
    assert.equal(ok(createImprovementProposalBodySchema, { ...base, proposal: null }), false);
    assert.equal(ok(createImprovementProposalBodySchema, { ...base, layer: "team" }), false);
    assert.equal(ok(createImprovementProposalBodySchema, { ...base, extra: 1 }), false);
    assert.equal(ok(createImprovementProposalBodySchema, { ...base, mission_id: "" }), false);
    assert.equal(ok(createImprovementProposalBodySchema, { ...base, rationale: "" }), false);
    assert.equal(ok(createImprovementProposalBodySchema, { ...base, title: "x".repeat(201) }), false);
    assert.equal(ok(createImprovementProposalBodySchema, { ...base, proposal: { blob: "x".repeat(65000) } }), true);
    assert.equal(ok(createImprovementProposalBodySchema, { ...base, proposal: { blob: "x".repeat(65536) } }), false);
  });

  it("14. respondImprovementProposal approve/reject 通过，非法 decision 与 note 超限拒绝", () => {
    assert.equal(ok(respondImprovementProposalBodySchema, { decision: "approve" }), true);
    assert.equal(ok(respondImprovementProposalBodySchema, { decision: "reject", note: "不采纳" }), true);
    assert.equal(ok(respondImprovementProposalBodySchema, { decision: "approve", note: "x".repeat(1000) }), true);
    assert.equal(ok(respondImprovementProposalBodySchema, { decision: "apply" }), false);
    assert.equal(ok(respondImprovementProposalBodySchema, { decision: "approve", note: "x".repeat(1001) }), false);
    assert.equal(ok(respondImprovementProposalBodySchema, {}), false);
    assert.equal(ok(respondImprovementProposalBodySchema, { decision: "approve", extra: 1 }), false);
  });

  it("15. improvementProposalListQuery 默认 limit 50 与过滤字段，非法枚举/边界拒绝", () => {
    const def = improvementProposalListQuerySchema.safeParse({});
    assert.ok(def.success);
    assert.equal(def.data.limit, 50);

    const filtered = improvementProposalListQuerySchema.safeParse({
      status: "pending_approval",
      mission_id: "m1",
      layer: "system",
      limit: "10",
    });
    assert.ok(filtered.success);
    assert.equal(filtered.data.limit, 10);
    assert.equal(filtered.data.layer, "system");
    assert.equal(ok(improvementProposalListQuerySchema, { status: "approved", layer: "workflow" }), true);
    assert.equal(ok(improvementProposalListQuerySchema, { status: "applied" }), false);
    assert.equal(ok(improvementProposalListQuerySchema, { layer: "memory" }), false);
    assert.equal(ok(improvementProposalListQuerySchema, { mission_id: "" }), false);
    assert.equal(ok(improvementProposalListQuerySchema, { limit: 0 }), false);
    assert.equal(ok(improvementProposalListQuerySchema, { limit: 201 }), false);
    assert.equal(ok(improvementProposalListQuerySchema, { extra: 1 }), false);
  });

  it("16. improvementProposalResponse / List 通过并拒绝未知字段", () => {
    assert.equal(ok(improvementProposalResponseSchema, { proposal: proposalView }), true);
    assert.equal(ok(improvementProposalResponseSchema, { proposal: proposalView, extra: 1 }), false);
    assert.equal(
      ok(improvementProposalResponseSchema, { proposal: { ...proposalView, status: "unknown" } }),
      false,
    );
    assert.equal(ok(improvementProposalListResponseSchema, { proposals: [proposalView] }), true);
    assert.equal(ok(improvementProposalListResponseSchema, { proposals: [] }), true);
    assert.equal(ok(improvementProposalListResponseSchema, { proposals: [], extra: 1 }), false);
  });
});

describe("CT6 使命洞察与错误码契约", () => {
  it("17. missionInsights 合法样本通过，缺嵌套字段/负数/未知字段拒绝，响应通过", () => {
    assert.equal(ok(missionInsightsSchema, insights), true);
    assert.equal(
      ok(missionInsightsSchema, {
        ...insights,
        budget: { ...insights.budget, hard_limit_tokens: null, available_tokens: null },
        last_cycle_summary: null,
      }),
      true,
    );
    assert.equal(ok(missionInsightsSchema, { ...insights, cycles: { ...insights.cycles, running: undefined } }), false);
    assert.equal(ok(missionInsightsSchema, { ...insights, tasks: { ...insights.tasks, ready: undefined } }), false);
    assert.equal(
      ok(missionInsightsSchema, { ...insights, budget: { ...insights.budget, used_tokens: undefined } }),
      false,
    );
    assert.equal(ok(missionInsightsSchema, { ...insights, cycles: { ...insights.cycles, total: -1 } }), false);
    assert.equal(ok(missionInsightsSchema, { ...insights, tasks: { ...insights.tasks, blocked: -1 } }), false);
    assert.equal(ok(missionInsightsSchema, { ...insights, budget: { ...insights.budget, used_tokens: -1 } }), false);
    assert.equal(ok(missionInsightsSchema, { ...insights, budget: { ...insights.budget, reserved_tokens: -1 } }), false);
    assert.equal(ok(missionInsightsSchema, { ...insights, memory_entries_count: -1 }), false);
    assert.equal(ok(missionInsightsSchema, { ...insights, review_runs_count: 1.5 }), false);
    assert.equal(ok(missionInsightsSchema, { ...insights, cycles: { ...insights.cycles, extra: 1 } }), false);
    assert.equal(ok(missionInsightsSchema, { ...insights, extra: 1 }), false);
    assert.equal(ok(missionInsightsResponseSchema, { insights }), true);
    assert.equal(ok(missionInsightsResponseSchema, { insights, extra: 1 }), false);
    assert.equal(ok(missionInsightsResponseSchema, {}), false);
  });

  it("18. 错误码 NOTIFICATION_NOT_FOUND / IMPROVEMENT_PROPOSAL_NOT_FOUND 值、分区与状态映射", () => {
    assert.ok(ERROR_AREAS.includes("NOTIFICATION"));
    assert.ok(ERROR_AREAS.includes("IMPROVEMENT"));
    assert.equal(ERROR_AREAS.indexOf("NOTIFICATION"), ERROR_AREAS.indexOf("UI_PACK") + 1);
    assert.equal(ERROR_AREAS.indexOf("IMPROVEMENT"), ERROR_AREAS.indexOf("NOTIFICATION") + 1);
    assert.equal(ERROR_CODES.NOTIFICATION_NOT_FOUND, "NXC-NOTIFICATION-NOT_FOUND");
    assert.equal(ERROR_CODES.IMPROVEMENT_PROPOSAL_NOT_FOUND, "NXC-IMPROVEMENT-NOT_FOUND");
    assert.equal(ERROR_HTTP_STATUS[ERROR_CODES.NOTIFICATION_NOT_FOUND], 404);
    assert.equal(ERROR_HTTP_STATUS[ERROR_CODES.IMPROVEMENT_PROPOSAL_NOT_FOUND], 404);
    const keys = Object.keys(ERROR_CODES);
    assert.equal(new Set(keys).size, keys.length);
    const values = Object.values(ERROR_CODES);
    assert.equal(new Set(values).size, values.length);
    for (const code of values) {
      assert.ok(code in ERROR_HTTP_STATUS, `缺少状态映射：${code}`);
    }
  });

  it("19. CT5/CT6 schema 可从包根导入并可用", () => {
    assert.equal(typeof notificationViewSchema.safeParse, "function");
    assert.equal(typeof notificationStatusSchema.safeParse, "function");
    assert.equal(typeof sessionMemoryModeSchema.safeParse, "function");
    assert.equal(typeof improvementProposalSchema.safeParse, "function");
    assert.equal(typeof missionInsightsSchema.safeParse, "function");
    assert.equal(notificationStatusSchema.parse("pending"), "pending");
    assert.equal(sessionMemoryModeSchema.parse("disabled"), "disabled");
    assert.equal(ok(notificationViewSchema, notification), true);
    assert.equal(ok(improvementProposalSchema, proposalView), true);
  });
});
