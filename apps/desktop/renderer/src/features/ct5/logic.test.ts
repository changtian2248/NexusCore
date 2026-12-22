import { describe, expect, it } from "vitest";
import {
  BEHAVIOR_TENDENCIES,
  DECISION_AUTHORITY_PRESETS,
  DECISION_KINDS,
  DECISION_REVERSIBILITIES,
  DECISION_STATUSES,
  FINDING_DISPOSITIONS,
  MEMORY_DREAM_RUN_STATUSES,
  MEMORY_ENTRY_TYPES,
  MEMORY_JOB_KINDS,
  MEMORY_JOB_STATUSES,
  MEMORY_SCOPE_KINDS,
  MEMORY_SCOPE_PRINCIPAL_KINDS,
  MISSION_STATUSES,
  NOTIFICATION_STATUSES,
  NXM_ENTRY_STATUSES,
  NXM_VALIDATION_STATUSES,
  RESOURCE_STRATEGIES,
  REVIEW_RUN_STATUSES,
  REVIEW_SEVERITIES,
  SESSION_MEMORY_MODES,
  WAKE_POLICY_MODES,
  createMissionBodySchema,
  legacyImportItemSchema,
  memoryImportBodySchema,
} from "@nexuscore/contracts";
import {
  BEHAVIOR_TENDENCY_LABELS,
  DECISION_AUTHORITY_LABELS,
  DECISION_KIND_LABELS,
  DECISION_REVERSIBILITY_LABELS,
  DECISION_STATUS_LABELS,
  DISPOSITION_ACTIONS,
  DISPOSITION_LABELS,
  MEMORY_DREAM_STATUS_LABELS,
  MEMORY_ENTRY_STATUS_LABELS,
  MEMORY_ENTRY_TYPE_LABELS,
  MEMORY_JOB_KIND_LABELS,
  MEMORY_JOB_STATUS_LABELS,
  MEMORY_MODE_LABELS,
  MISSION_STATUS_LABELS,
  NOTIFICATION_KIND_LABELS,
  NOTIFICATION_STATUS_LABELS,
  NXM_VALIDATION_STATUS_LABELS,
  PRINCIPAL_KIND_LABELS,
  RESOURCE_STRATEGY_LABELS,
  REVIEW_RUN_STATUS_LABELS,
  REVIEW_SEVERITY_LABELS,
  RULE_PROPOSAL_STATUS_LABELS,
  WAKE_MODE_LABELS,
  behaviorTendencyLabel,
  budgetAvailableLabel,
  budgetHardLabel,
  buildEntryCreateBody,
  buildEntryPatchBody,
  buildExportDownload,
  buildGrantBody,
  buildMissionBody,
  decisionAuthorityLabel,
  decisionKindLabel,
  decisionReversibilityLabel,
  decisionStatusLabel,
  describeBudget,
  dispositionLabel,
  formatDuration,
  formatTime,
  formatTokenCount,
  legacyCandidateToImportItem,
  memoryDreamStatusLabel,
  memoryEntryStatusLabel,
  memoryEntryTypeLabel,
  memoryJobKindLabel,
  memoryJobStatusLabel,
  memoryModeLabel,
  missionActionLabel,
  missionStatusLabel,
  notificationDigest,
  notificationKindLabel,
  notificationStatusLabel,
  nxmValidationStatusLabel,
  parseImportJson,
  principalKindLabel,
  resourceStrategyLabel,
  reviewRunStatusLabel,
  reviewSeverityLabel,
  ruleProposalStatusLabel,
  scopeDisplayName,
  scopeKindLabel,
  summarizeJson,
  truncateWithEllipsis,
  wakeModeLabel,
} from "./logic.js";
import type { BudgetViewInput, MissionFormInput } from "./logic.js";
import type { LegacyCandidate, MemoryExport, MemoryScopeKind } from "@nexuscore/contracts";

const HAS_CHINESE = /[\u4e00-\u9fff]/;

function baseMissionForm(overrides: Partial<MissionFormInput> = {}): MissionFormInput {
  return {
    title: "  每周竞品简报  ",
    purpose: "持续跟踪竞品动态",
    objective: "每周产出一页简报",
    intervalSeconds: "1800",
    wakeMode: "interval",
    decisionAuthority: "collaborative_delegation",
    behaviorTendency: "independent_partner",
    resourceStrategy: "lean",
    timezone: "Asia/Shanghai",
    ...overrides,
  };
}

describe("buildMissionBody", () => {
  it("合法 interval 表单 → 契约字段 / 枚举 / wake_policy / interval_seconds 正确", () => {
    const result = buildMissionBody(baseMissionForm());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const body = result.body;
    expect(body.title).toBe("每周竞品简报");
    expect(body.purpose).toBe("持续跟踪竞品动态");
    expect(body.objective).toBe("每周产出一页简报");
    expect(body.metrics).toEqual([]);
    expect(body.deadline).toBeNull();
    expect(body.review_interval).toBeNull();
    expect(body.scope).toEqual([]);
    expect(body.non_goals).toEqual([]);
    expect(body.resource_refs).toEqual([]);
    expect(body.wake_policy).toEqual({
      mode: "interval",
      min_cooldown_seconds: 3600,
      interval_seconds: 1800,
      max_next_wake_days: 30,
      timezone: "Asia/Shanghai",
    });
    expect(body.completion_policy).toEqual({
      on_target: "maintain",
      on_behind: "replan",
      on_deadline: "report",
    });
    expect(body.decision_authority).toBe("collaborative_delegation");
    expect(body.behavior_tendency).toBe("independent_partner");
    expect(body.resource_strategy).toBe("lean");
    expect(createMissionBodySchema.safeParse(body).success).toBe(true);
  });

  it("agent_decides / manual_only 时 interval_seconds 为 null（忽略间隔输入）", () => {
    for (const wakeMode of ["agent_decides", "manual_only"] as const) {
      const result = buildMissionBody(
        baseMissionForm({ wakeMode, intervalSeconds: "not-a-number", resourceStrategy: "frontier" }),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.body.wake_policy.mode).toBe(wakeMode);
      expect(result.body.wake_policy.interval_seconds).toBeNull();
      expect(result.body.resource_strategy).toBe("frontier");
    }
  });

  it("interval 模式下数字类型与超大间隔安全截断", () => {
    const numeric = buildMissionBody(baseMissionForm({ intervalSeconds: 90 }));
    expect(numeric.ok).toBe(true);
    if (numeric.ok) expect(numeric.body.wake_policy.interval_seconds).toBe(90);

    const huge = buildMissionBody(baseMissionForm({ intervalSeconds: 9_999_999_999 }));
    expect(huge.ok).toBe(true);
    if (huge.ok) expect(huge.body.wake_policy.interval_seconds).toBe(2_147_483_647);
  });

  it("空 title/purpose/objective、非法 interval 或非法枚举 → { ok:false, errors }", () => {
    const empty = buildMissionBody(
      baseMissionForm({ title: "   ", purpose: "", objective: "  " }),
    );
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.errors.length).toBeGreaterThanOrEqual(3);
      expect(empty.errors.join(" ")).toContain("标题");
      expect(empty.errors.join(" ")).toContain("目的");
      expect(empty.errors.join(" ")).toContain("目标");
    }

    for (const badInterval of ["0", "-5", "1.5", "abc", ""]) {
      const result = buildMissionBody(baseMissionForm({ intervalSeconds: badInterval }));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.join(" ")).toContain("正整数");
    }

    const badEnums = buildMissionBody(
      baseMissionForm({
        wakeMode: "sometimes",
        decisionAuthority: "boss_mode",
        behaviorTendency: "chaotic",
        resourceStrategy: "unlimited",
      }),
    );
    expect(badEnums.ok).toBe(false);
    if (!badEnums.ok) expect(badEnums.errors.length).toBeGreaterThanOrEqual(4);
  });
});

describe("describeBudget", () => {
  it("frontier（hard null / available null）→ 无上限（未设护栏）与来源标签", () => {
    const view: BudgetViewInput = {
      strategy: "frontier",
      hard_limit_tokens: null,
      used_tokens: 1234,
      reserved_tokens: 10,
      available_tokens: null,
      unknown_usage_tokens: 0,
      granted_extra_tokens: 0,
      usage_by_source: { provider: 1234, estimate: 0, simulated: 0, unknown: 0 },
    };
    const desc = describeBudget(view);
    expect(desc.used).toBe(1234);
    expect(desc.reserved).toBe(10);
    expect(desc.available).toBeNull();
    expect(desc.hard).toBeNull();
    expect(desc.unknown).toBe(0);
    expect(desc.granted).toBe(0);
    expect(desc.sourceLabels).toContain("官方用量（provider）");
    expect(desc.sourceLabels).not.toContain("手填预算");
    expect(desc.flags).toEqual([]);
    expect(budgetAvailableLabel(desc)).toBe("无上限（未设护栏）");
    expect(budgetHardLabel(desc)).toBe("无上限");
  });

  it("frontier 填了硬上限就按上限显示（S2-05，不许盖成无上限）", () => {
    const desc = describeBudget({
      strategy: "frontier",
      hard_limit_tokens: 1_000_000,
      used_tokens: 900_000,
      reserved_tokens: 50_000,
      available_tokens: 50_000,
      unknown_usage_tokens: 0,
      granted_extra_tokens: 0,
      usage_by_source: { provider: 900_000, estimate: 0, simulated: 0, unknown: 0 },
    });
    expect(desc.hard).toBe(1_000_000);
    expect(desc.available).toBe(50_000);
    expect(budgetAvailableLabel(desc)).not.toContain("无上限");
  });

  it("lean hard 1000/used 200/reserved 50/unknown 30/granted 100 → 字段与四个来源标签", () => {
    const desc = describeBudget({
      strategy: "lean",
      hard_limit_tokens: 1000,
      used_tokens: 200,
      reserved_tokens: 50,
      available_tokens: null,
      unknown_usage_tokens: 30,
      granted_extra_tokens: 100,
      usage_by_source: { provider: 170, estimate: 0, simulated: 0, unknown: 30 },
    });
    expect(desc.used).toBe(200);
    expect(desc.reserved).toBe(50);
    expect(desc.hard).toBe(1000);
    expect(desc.available).toBe(750);
    expect(desc.unknown).toBe(30);
    expect(desc.granted).toBe(100);
    for (const label of ["官方用量", "未知", "手填预算", "批准增额"]) {
      expect(desc.sourceLabels.some((item) => item.includes(label))).toBe(true);
    }
    expect(desc.flags).toContain("含未知用量（按预留结算）");
    expect(desc.flags).toContain("含用户批准增额");
    expect(budgetAvailableLabel(desc)).toBe("750");
    expect(budgetHardLabel(desc)).toBe("1,000");
  });

  it("优先使用服务端 available_tokens；lean 但 hard null 仍按无上限处理", () => {
    const withServerAvailable = describeBudget({
      strategy: "lean",
      hard_limit_tokens: 5000,
      used_tokens: 100,
      reserved_tokens: 0,
      available_tokens: 4900,
      unknown_usage_tokens: 0,
      granted_extra_tokens: 0,
    });
    expect(withServerAvailable.available).toBe(4900);

    const noHard = describeBudget({
      strategy: "lean",
      hard_limit_tokens: null,
      used_tokens: 10,
      reserved_tokens: 5,
      available_tokens: 999,
      unknown_usage_tokens: 0,
      granted_extra_tokens: 0,
    });
    expect(noHard.hard).toBeNull();
    expect(noHard.available).toBeNull();
    expect(noHard.sourceLabels).not.toContain("手填预算");
  });
});

describe("buildEntryCreateBody", () => {
  it("合法表单（英文/中文逗号分隔 tags）→ body 正确，summary 截断 ≤600", () => {
    const result = buildEntryCreateBody("scope_user_default", {
      type: "project",
      title: "  偏好设置  ",
      summary: "摘".repeat(700),
      body_md: "正文内容",
      tags: "alpha, beta，gamma,alpha\n delta",
      idempotency_key: "idem-1",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body.scope_id).toBe("scope_user_default");
    expect(result.body.type).toBe("project");
    expect(result.body.title).toBe("偏好设置");
    expect(result.body.body_md).toBe("正文内容");
    expect(result.body.tags).toEqual(["alpha", "beta", "gamma", "delta"]);
    expect(result.body.summary.length).toBe(600);
    expect(result.body.summary).toBe("摘".repeat(600));
    expect(result.body.idempotency_key).toBe("idem-1");
  });

  it("空 title/body、空作用域或非法类型 → 错误", () => {
    const empty = buildEntryCreateBody("scope_user_default", {
      type: "user",
      title: "  ",
      body_md: "   ",
      tags: "",
    });
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.errors.join(" ")).toContain("标题");
      expect(empty.errors.join(" ")).toContain("正文");
    }

    const badScope = buildEntryCreateBody("  ", { type: "user", title: "T", body_md: "B" });
    expect(badScope.ok).toBe(false);
    const badType = buildEntryCreateBody("scope_user_default", {
      type: "secret",
      title: "T",
      body_md: "B",
    });
    expect(badType.ok).toBe(false);
  });
});

describe("buildEntryPatchBody", () => {
  const entry = {
    type: "user" as const,
    title: "旧标题",
    summary: "旧摘要",
    body_md: "旧正文",
    tags: ["a", "b"],
    revision: 3,
  };

  it("仅输出修改字段并带 expected_revision；未变字段不出现", () => {
    const result = buildEntryPatchBody(entry, {
      type: "user",
      title: "新标题",
      summary: "旧摘要",
      body_md: "旧正文",
      tags: "b, a",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toEqual({ expected_revision: 3, title: "新标题" });
    expect("summary" in result.body).toBe(false);
    expect("body_md" in result.body).toBe(false);
    expect("type" in result.body).toBe(false);
    expect("tags" in result.body).toBe(false);
  });

  it("类型/正文/tags 变化时输出对应字段", () => {
    const result = buildEntryPatchBody(entry, {
      type: "feedback",
      title: "旧标题",
      summary: "新摘要",
      body_md: "新正文",
      tags: "a, b, c",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toEqual({
      expected_revision: 3,
      summary: "新摘要",
      body_md: "新正文",
      type: "feedback",
      tags: ["a", "b", "c"],
    });
    expect("title" in result.body).toBe(false);
  });

  it("无改动或校验失败 → { ok:false, errors }", () => {
    const unchanged = buildEntryPatchBody(entry, {
      type: "user",
      title: "旧标题",
      summary: "旧摘要",
      body_md: "旧正文",
      tags: ["a", "b"],
    });
    expect(unchanged.ok).toBe(false);
    if (!unchanged.ok) expect(unchanged.errors.length).toBeGreaterThan(0);

    const emptyTitle = buildEntryPatchBody(entry, {
      type: "user",
      title: "   ",
      summary: "旧摘要",
      body_md: "旧正文",
      tags: ["a", "b"],
    });
    expect(emptyTitle.ok).toBe(false);
  });
});

describe("buildGrantBody", () => {
  it("合法 session 授权 → body 字段正确（principal_id 去空白）", () => {
    const result = buildGrantBody({
      principal_kind: "session",
      principal_id: "  ses_01  ",
      can_read: true,
      can_write: false,
      can_forget: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toEqual({
      principal_kind: "session",
      principal_id: "ses_01",
      can_read: true,
      can_write: false,
      can_forget: true,
    });
  });

  it("空 principal_id / 非法 kind → 错误", () => {
    const emptyId = buildGrantBody({
      principal_kind: "agent",
      principal_id: "   ",
      can_read: true,
      can_write: false,
      can_forget: false,
    });
    expect(emptyId.ok).toBe(false);
    if (!emptyId.ok) expect(emptyId.errors.join(" ")).toContain("ID");

    const badKind = buildGrantBody({
      principal_kind: "robot",
      principal_id: "x",
      can_read: true,
      can_write: false,
      can_forget: false,
    });
    expect(badKind.ok).toBe(false);
    if (!badKind.ok) expect(badKind.errors.join(" ")).toContain("主体种类");
  });
});

describe("parseImportJson / buildExportDownload", () => {
  const exportEntry = {
    id: "mem_01",
    scope_id: "scope_user_default",
    type: "feedback",
    title: "导出条目",
    summary: "摘要",
    body_md: "正文",
    status: "active",
    revision: 4,
    tags: ["t1"],
    source_refs: ["ref://a"],
    confidence: 0.7,
    verified_at: "2026-12-19T00:00:00.000Z",
    expires_at: null,
    experience: null,
    created_at: "2026-12-18T00:00:00.000Z",
    updated_at: "2026-12-19T00:00:00.000Z",
  };
  const exportPayload: MemoryExport = {
    schema_version: 1,
    exported_at: "2026-12-20T02:03:04.000Z",
    scope: {
      id: "scope_user_default",
      kind: "user" as MemoryScopeKind,
      owner: "owner",
      name: "用户默认",
      access_policy: "owner_only",
      created_at: "2026-12-18T00:00:00.000Z",
      updated_at: "2026-12-18T00:00:00.000Z",
    },
    entries: [
      exportEntry,
      {
        ...exportEntry,
        id: "mem_02",
        title: "第二条",
        idempotency_key: "keep-me",
        change_reason: "导入原因",
      } as unknown as (typeof exportEntry),
    ] as unknown as MemoryExport["entries"],
  };

  it("解析导出格式：剔除只读字段、scope_id 改为 target、保留 idempotency_key", () => {
    const result = parseImportJson(JSON.stringify(exportPayload), "scope_mission_9");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body.target_scope_id).toBe("scope_mission_9");
    expect(result.body.entries).toHaveLength(2);
    const first = result.body.entries[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    expect(first.scope_id).toBe("scope_mission_9");
    expect(first.type).toBe("feedback");
    expect(first.title).toBe("导出条目");
    for (const readonlyKey of [
      "id",
      "status",
      "revision",
      "created_at",
      "updated_at",
      "verified_at",
    ]) {
      expect(readonlyKey in first).toBe(false);
    }
    for (const entry of result.body.entries) {
      expect(entry.scope_id).toBe("scope_mission_9");
    }
    const second = result.body.entries[1];
    expect(second?.idempotency_key).toBe("keep-me");
    expect(second?.change_reason).toBe("导入原因");
    expect(memoryImportBodySchema.safeParse(result.body).success).toBe(true);
  });

  it("支持 { entries: [...] } 格式；非法 JSON / 缺 entries / 空 entries / 超 500 条 → 错误", () => {
    const simple = parseImportJson(
      JSON.stringify({ entries: [{ type: "user", title: "T", body_md: "B" }] }),
      "scope_a",
    );
    expect(simple.ok).toBe(true);
    if (simple.ok) {
      expect(simple.body.entries[0]?.scope_id).toBe("scope_a");
      expect(simple.body.entries[0]?.tags).toEqual([]);
    }

    const badJson = parseImportJson("{not json", "scope_a");
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) expect(badJson.body).toBeNull();

    expect(parseImportJson(JSON.stringify({ entries: [] }), "scope_a").ok).toBe(false);
    expect(parseImportJson(JSON.stringify({ items: [] }), "scope_a").ok).toBe(false);
    expect(parseImportJson("[]", "scope_a").ok).toBe(false);

    const tooMany = Array.from({ length: 501 }, (_, i) => ({
      type: "user",
      title: `T${i}`,
      body_md: "B",
    }));
    const overflow = parseImportJson(JSON.stringify({ entries: tooMany }), "scope_a");
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.errors.join(" ")).toContain("500");

    const invalidEntry = parseImportJson(
      JSON.stringify({ entries: [{ type: "user", title: "", body_md: "B" }] }),
      "scope_a",
    );
    expect(invalidEntry.ok).toBe(false);
    if (!invalidEntry.ok) expect(invalidEntry.errors.join(" ")).toContain("第 1 条");

    const emptyTarget = parseImportJson(JSON.stringify({ entries: tooMany.slice(0, 1) }), "  ");
    expect(emptyTarget.ok).toBe(false);
  });

  it("buildExportDownload：文件名 .json，文本可 JSON.parse 且内容一致", () => {
    const download = buildExportDownload(exportPayload);
    expect(download.filename.endsWith(".json")).toBe(true);
    expect(download.filename).toContain("scope_user_default");
    expect(download.filename.startsWith("nexus-memory-")).toBe(true);
    const parsed = JSON.parse(download.text) as unknown;
    expect(parsed).toEqual(JSON.parse(JSON.stringify(exportPayload)));
  });
});

describe("legacyCandidateToImportItem", () => {
  const candidate: LegacyCandidate = {
    candidate_id: "cand_01",
    source_path: "C:/Users/demo/.claude/CLAUDE.md",
    excerpt: "# 旧规则标题\n\n- 优先使用 pnpm\n- 不要修改全局配置",
    suggested_type: "feedback",
    suggested_scope_kind: "project",
    confidence: 0.82,
    kind: "memory",
    kind_reason: "事实陈述",
    body_md: "# 旧规则标题\n\n- 优先使用 pnpm\n- 不要修改全局配置",
    title: "旧规则标题",
  };

  it("字段映射：excerpt→body_md、title/summary 派生、tags legacy、幂等键 = candidate_id", () => {
    const item = legacyCandidateToImportItem(candidate, "scope_user_default");
    expect(item.candidate_id).toBe("cand_01");
    expect(item.source_path).toBe(candidate.source_path);
    expect(item.type).toBe("feedback");
    expect(item.title).toBe("旧规则标题");
    expect(item.summary).toContain("优先使用 pnpm");
    expect(item.summary.length).toBeLessThanOrEqual(280);
    expect(item.body_md).toBe(candidate.excerpt);
    expect(item.tags).toEqual(["legacy"]);
    expect(item.idempotency_key).toBe("cand_01");
    expect(legacyImportItemSchema.safeParse(item).success).toBe(true);
    // strict 契约不接受 item.scope_id / source_refs / change_reason：
    // scope_id 在导入请求体顶层传，source_refs 与 change_reason 由后端 importLegacy 统一补齐。
    expect("scope_id" in item).toBe(false);
    expect("source_refs" in item).toBe(false);
    expect("change_reason" in item).toBe(false);
  });

  it("支持 overrides，空 excerpt 也有合法回退", () => {
    const overridden = legacyCandidateToImportItem(candidate, "scope_x", {
      type: "reference",
      title: "自定义标题",
      tags: ["legacy", "imported"],
    });
    expect(overridden.type).toBe("reference");
    expect(overridden.title).toBe("自定义标题");
    expect(overridden.tags).toEqual(["legacy", "imported"]);

    const empty: LegacyCandidate = { ...candidate, candidate_id: "cand_empty", excerpt: "   " };
    const item = legacyCandidateToImportItem(empty, "scope_x");
    expect(item.title.length).toBeGreaterThan(0);
    expect(item.body_md.length).toBeGreaterThan(0);
    expect(legacyImportItemSchema.safeParse(item).success).toBe(true);
  });
});

describe("中文展示映射覆盖全部枚举值", () => {
  function expectLabels(
    values: readonly string[],
    labelFn: (value: string) => string,
    map: Record<string, string>,
    name: string,
  ): void {
    for (const value of values) {
      const label = labelFn(value);
      expect(label.length, `${name}.${value}`).toBeGreaterThan(0);
      expect(HAS_CHINESE.test(label), `${name}.${value} = ${label}`).toBe(true);
      // 回退标签形如「未知模式（x）」；合法的「未知」（可逆性）不应被误判
      expect(/^未知\S*（/.test(label), `${name}.${value} = ${label}`).toBe(false);
      expect(map[value]).toBe(label);
    }
  }

  it("会话记忆模式 / 通知状态 / 通知类型", () => {
    expectLabels(SESSION_MEMORY_MODES, memoryModeLabel, MEMORY_MODE_LABELS, "memoryMode");
    expectLabels(NOTIFICATION_STATUSES, notificationStatusLabel, NOTIFICATION_STATUS_LABELS, "notificationStatus");
    const kinds = Object.keys(NOTIFICATION_KIND_LABELS);
    expect(kinds.length).toBeGreaterThanOrEqual(5);
    for (const kind of kinds) {
      const label = notificationKindLabel(kind);
      expect(label.length).toBeGreaterThan(0);
      expect(HAS_CHINESE.test(label)).toBe(true);
      expect(label).toBe(NOTIFICATION_KIND_LABELS[kind]);
    }
    expect(notificationKindLabel("custom.unknown")).toContain("系统通知");
    expect(notificationKindLabel("")).toBe("系统通知");
    // 后端事件钩子约定的 5 类通知均有中文标签
    for (const kind of [
      "decision.requested",
      "budget.exhausted",
      "budget.increase_requested",
      "mission.completed",
      "review.completed",
    ]) {
      expect(NOTIFICATION_KIND_LABELS[kind]).toBeDefined();
    }
  });

  it("决策 / 使命 / 预设 / 审查 / 记忆枚举", () => {
    expectLabels(DECISION_STATUSES, decisionStatusLabel, DECISION_STATUS_LABELS, "decisionStatus");
    expectLabels(DECISION_KINDS, decisionKindLabel, DECISION_KIND_LABELS, "decisionKind");
    expectLabels(
      DECISION_REVERSIBILITIES,
      decisionReversibilityLabel,
      DECISION_REVERSIBILITY_LABELS,
      "decisionReversibility",
    );
    expectLabels(MISSION_STATUSES, missionStatusLabel, MISSION_STATUS_LABELS, "missionStatus");
    expectLabels(WAKE_POLICY_MODES, wakeModeLabel, WAKE_MODE_LABELS, "wakeMode");
    expectLabels(
      DECISION_AUTHORITY_PRESETS,
      decisionAuthorityLabel,
      DECISION_AUTHORITY_LABELS,
      "decisionAuthority",
    );
    expectLabels(BEHAVIOR_TENDENCIES, behaviorTendencyLabel, BEHAVIOR_TENDENCY_LABELS, "behaviorTendency");
    expectLabels(RESOURCE_STRATEGIES, resourceStrategyLabel, RESOURCE_STRATEGY_LABELS, "resourceStrategy");
    expectLabels(REVIEW_RUN_STATUSES, reviewRunStatusLabel, REVIEW_RUN_STATUS_LABELS, "reviewRunStatus");
    expectLabels(REVIEW_SEVERITIES, reviewSeverityLabel, REVIEW_SEVERITY_LABELS, "reviewSeverity");
    expectLabels(FINDING_DISPOSITIONS, dispositionLabel, DISPOSITION_LABELS, "disposition");
    expectLabels(MEMORY_ENTRY_TYPES, memoryEntryTypeLabel, MEMORY_ENTRY_TYPE_LABELS, "memoryEntryType");
    expectLabels(NXM_ENTRY_STATUSES, memoryEntryStatusLabel, MEMORY_ENTRY_STATUS_LABELS, "memoryEntryStatus");
    expectLabels(
      NXM_VALIDATION_STATUSES,
      nxmValidationStatusLabel,
      NXM_VALIDATION_STATUS_LABELS,
      "nxmValidationStatus",
    );
    expectLabels(MEMORY_SCOPE_KINDS, scopeKindLabel, {
      user: "用户",
      project: "项目",
      team: "团队",
      agent: "智能体",
      mission: "使命",
    }, "scopeKind");
    expectLabels(
      MEMORY_SCOPE_PRINCIPAL_KINDS,
      principalKindLabel,
      PRINCIPAL_KIND_LABELS,
      "principalKind",
    );
    expectLabels(MEMORY_JOB_KINDS, memoryJobKindLabel, MEMORY_JOB_KIND_LABELS, "memoryJobKind");
    expectLabels(MEMORY_JOB_STATUSES, memoryJobStatusLabel, MEMORY_JOB_STATUS_LABELS, "memoryJobStatus");
    expectLabels(
      MEMORY_DREAM_RUN_STATUSES,
      memoryDreamStatusLabel,
      MEMORY_DREAM_STATUS_LABELS,
      "memoryDreamStatus",
    );
    for (const [key, label] of Object.entries(RULE_PROPOSAL_STATUS_LABELS)) {
      expect(ruleProposalStatusLabel(key)).toBe(label);
      expect(HAS_CHINESE.test(label)).toBe(true);
    }
    expect(DISPOSITION_ACTIONS).toEqual(["adopt", "trial", "defer", "reject", "user_decision"]);
    expect(missionActionLabel("stop")).toBe("停止并归档");
    expect(missionActionLabel("wake")).toBe("唤醒");
    expect(
      scopeDisplayName({ id: "scope_user_default", kind: "user", name: "用户默认" }),
    ).toBe("用户默认 (user:scope_user_default)");
  });
});

describe("格式化工具边界", () => {
  it("formatTokenCount：null / 0 / 大数 / 负数 / 非有限数", () => {
    expect(formatTokenCount(null)).toBe("—");
    expect(formatTokenCount(undefined)).toBe("—");
    expect(formatTokenCount(Number.NaN)).toBe("—");
    expect(formatTokenCount(Number.POSITIVE_INFINITY)).toBe("—");
    expect(formatTokenCount(-5)).toBe("—");
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(1000)).toBe("1,000");
    expect(formatTokenCount(12_345)).toBe("1.2 万");
    expect(formatTokenCount(100_000)).toBe("10 万");
    expect(formatTokenCount(100_000_000)).toBe("1 亿");
    expect(formatTokenCount(123_456_789)).toBe("1.23 亿");
  });

  it("formatDuration：0 / 毫秒 / 秒 / 分 / 小时 / 天 / 非法值", () => {
    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(Number.NaN)).toBe("—");
    expect(formatDuration(-1)).toBe("—");
    expect(formatDuration(0)).toBe("0 秒");
    expect(formatDuration(500)).toBe("500 毫秒");
    expect(formatDuration(1500)).toBe("1.5 秒");
    expect(formatDuration(60_000)).toBe("1 分钟");
    expect(formatDuration(65_000)).toBe("1 分 5 秒");
    expect(formatDuration(3_600_000)).toBe("1 小时");
    expect(formatDuration(3_660_000)).toBe("1 小时 1 分");
    expect(formatDuration(86_400_000)).toBe("1 天");
    expect(formatDuration(90_000_000)).toBe("1 天 1 小时");
  });

  it("formatTime：合法 ISO → 本地时间格式；null / 空串 / 非法日期 → 「—」", () => {
    expect(formatTime(null)).toBe("—");
    expect(formatTime(undefined)).toBe("—");
    expect(formatTime("")).toBe("—");
    expect(formatTime("not-a-date")).toBe("—");
    const iso = "2026-12-20T02:03:04.000Z";
    const formatted = formatTime(iso);
    const match = formatted.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/);
    expect(match).not.toBeNull();
    // 验本地时间语义而非写死特定时区日期前缀（如 UTC-8 下 2026-12-20T02:03Z 为 2026-12-19 18:03）。
    const parsedLocal = new Date(
      Number(match![1]),
      Number(match![2]) - 1,
      Number(match![3]),
      Number(match![4]),
      Number(match![5]),
    );
    expect(parsedLocal.getTime()).toBe(Math.floor(Date.parse(iso) / 60_000) * 60_000);
  });

  it("summarizeJson / truncateWithEllipsis 截断语义", () => {
    expect(summarizeJson({ a: 1 }, 40)).toBe('{"a":1}');
    const long = summarizeJson({ text: "x".repeat(200) }, 30);
    expect(Array.from(long).length).toBeLessThanOrEqual(30);
    expect(long.endsWith("…")).toBe(true);
    expect(truncateWithEllipsis("abcdef", 4)).toBe("abc…");
    expect(truncateWithEllipsis("ab", 4)).toBe("ab");
    expect(truncateWithEllipsis("abc", 0)).toBe("");
  });

  it("notificationDigest：摘要拼接与截断、空载荷回退", () => {
    const digest = notificationDigest({
      decision_id: "dec_01",
      title: "是否批准预算增额",
      amount_tokens: 5000,
      reason: "需要扩额",
    });
    expect(digest).toContain("是否批准预算增额");
    expect(digest).toContain("决策 dec_01");
    expect(digest).toContain("申请增额 5,000 token");
    expect(digest).toContain("需要扩额");

    const review = notificationDigest({ review_run_id: "rev_01", findings_count: 3 });
    expect(review).toContain("3 条审查发现");
    expect(review).toContain("审查 rev_01");

    const longDigest = notificationDigest({ title: "长".repeat(300) });
    expect(Array.from(longDigest).length).toBeLessThanOrEqual(96);
    expect(longDigest.endsWith("…")).toBe(true);

    expect(notificationDigest({})).toBe("（无摘要）");
    expect(notificationDigest(null)).toBe("（无摘要）");
  });
});
