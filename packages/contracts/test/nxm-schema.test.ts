import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  MEMORY_ACCESS_ACTIONS,
  MEMORY_SCOPE_ACCESS_POLICIES,
  MEMORY_SCOPE_KINDS,
  MEMORY_TOOL_DEFINITIONS,
  NEXUS_MEMORY_TOOLS,
  memoryToolsForAccess,
  createMemoryScopeBodySchema,
  forgetEntryBodySchema,
  freshEyesRunBodySchema,
  freshEyesRunResponseSchema,
  grantMemoryScopeBodySchema,
  legacyCandidateSchema,
  legacyImportBodySchema,
  legacyImportResultSchema,
  legacyScanBodySchema,
  legacyScanResultSchema,
  memoryAccessEventSchema,
  memoryForgetResultSchema,
  memoryIndexSchema,
  memoryInjectionSchema,
  memoryReadResultSchema,
  memoryRuleProposalSchema,
  memoryScopeGrantSchema,
  memoryScopeSchema,
  memorySearchQuerySchema,
  memorySearchResultSchema,
  memoryTombstoneSchema,
  memoryToolForgetInputSchema,
  memoryToolIndexInputSchema,
  memoryToolNameSchema,
  memoryToolProposeRuleInputSchema,
  memoryToolReadInputSchema,
  memoryToolSearchInputSchema,
  memoryToolUpsertInputSchema,
  reviewFindingInputSchema,
  reviewReportBodySchema,
  reviewReportResponseSchema,
  upsertEntryResultSchema,
} from "../src/index.js";
// nxm 版本已重命名（CT3-BE-01-R）：NXM_ENTRY_STATUSES / nxmCreateMemoryEntryBodySchema / NxmCreateMemoryEntryBody。
import {
  NXM_ENTRY_STATUSES,
  MEMORY_ENTRY_TYPES,
  nxmCreateMemoryEntryBodySchema,
  nxmEntrySchema,
  nxmRevisionSchema,
  updateMemoryEntryBodySchema,
} from "../src/nxm/entries.js";

const NOW = "2026-12-19T00:00:00.000Z";

const entry = {
  id: "e1",
  scope_id: "s1",
  type: "user",
  title: "偏好",
  summary: "摘要",
  body_md: "# 正文",
  status: "active",
  revision: 1,
  tags: ["t1"],
  source_refs: ["a.md"],
  confidence: 0.5,
  verified_at: null,
  expires_at: null,
  created_at: NOW,
  updated_at: NOW,
} as const;

const scope = {
  id: "s1",
  kind: "user",
  owner: "owner",
  name: "用户",
  access_policy: "granted",
  created_at: NOW,
  updated_at: NOW,
} as const;

const reviewRun = {
  id: "rr1",
  mission_id: "m1",
  cycle_id: null,
  reviewer_agent_id: "a1",
  reviewer_session_id: "se1",
  harness_id: "codex",
  model: null,
  status: "running",
  isolation: {
    fresh_session: true,
    memory_injection: "none",
    history_passed: false,
    resume_disabled: true,
    harness_auto_memory: "unknown",
    project_instructions: "unknown",
    degradation_labels: ["isolation_unverified"],
    notes: null,
  },
  report_artifact_id: null,
  report_summary: null,
  started_at: NOW,
  ended_at: null,
  created_at: NOW,
} as const;

const injection = {
  session_id: null,
  scopes: [],
  instruction_template: "",
  index_text: "",
  token_estimate: 0,
  truncated: false,
  memory_enabled: false,
  read_only: false,
  degradation_labels: ["memory_disabled"],
  generated_at: NOW,
} as const;

describe("nxm 枚举", () => {
  it("冻结长度与唯一性", () => {
    assert.equal(MEMORY_SCOPE_KINDS.length, 5);
    assert.equal(MEMORY_SCOPE_ACCESS_POLICIES.length, 2); // C7 删掉没有授权语义的 shared
    assert.equal(MEMORY_ENTRY_TYPES.length, 4);
    assert.equal(NXM_ENTRY_STATUSES.length, 3);
    assert.equal(NEXUS_MEMORY_TOOLS.length, 6);
    assert.equal(MEMORY_ACCESS_ACTIONS.length, 9);
    for (const list of [
      MEMORY_SCOPE_KINDS,
      MEMORY_SCOPE_ACCESS_POLICIES,
      MEMORY_ENTRY_TYPES,
      NXM_ENTRY_STATUSES,
      NEXUS_MEMORY_TOOLS,
      MEMORY_ACCESS_ACTIONS,
    ]) {
      assert.equal(new Set(list).size, list.length);
    }
    assert.ok(memoryToolNameSchema.safeParse("nexus_memory.index").success);
    assert.equal(memoryToolNameSchema.safeParse("nexus_memory.unknown").success, false);
  });
});

describe("nxm/scopes", () => {
  it("memoryScopeSchema 正反例", () => {
    assert.ok(memoryScopeSchema.safeParse(scope).success);
    assert.equal(memoryScopeSchema.safeParse({ ...scope, extra: 1 }).success, false);
    assert.equal(memoryScopeSchema.safeParse({ ...scope, kind: "other" }).success, false);
  });

  it("createMemoryScopeBodySchema 正反例", () => {
    assert.ok(createMemoryScopeBodySchema.safeParse({ kind: "user", owner: "owner", name: "n" }).success);
    assert.equal(createMemoryScopeBodySchema.safeParse({ kind: "user", owner: "owner" }).success, false);
    assert.equal(
      createMemoryScopeBodySchema.safeParse({ kind: "user", owner: "owner", name: "n", x: 1 }).success,
      false,
    );
    assert.equal(
      createMemoryScopeBodySchema.safeParse({ kind: "nope", owner: "owner", name: "n" }).success,
      false,
    );
  });

  it("grant 默认值与反例", () => {
    const parsed = grantMemoryScopeBodySchema.parse({ principal_kind: "session", principal_id: "se1" });
    assert.equal(parsed.can_read, true);
    assert.equal(parsed.can_write, false);
    assert.equal(parsed.can_forget, false);
    assert.ok(
      memoryScopeGrantSchema.safeParse({
        id: "g1",
        scope_id: "s1",
        principal_kind: "agent",
        principal_id: "a1",
        can_read: true,
        can_write: false,
        can_forget: false,
        created_at: NOW,
      }).success,
    );
    assert.equal(
      grantMemoryScopeBodySchema.safeParse({ principal_kind: "robot", principal_id: "x" }).success,
      false,
    );
    assert.equal(
      grantMemoryScopeBodySchema.safeParse({ principal_kind: "owner", principal_id: "" }).success,
      false,
    );
  });
});

describe("nxm/entries", () => {
  it("nxmEntrySchema 正反例", () => {
    assert.ok(nxmEntrySchema.safeParse(entry).success);
    assert.ok(nxmEntrySchema.safeParse({ ...entry, confidence: null, verified_at: NOW }).success);
    assert.equal(nxmEntrySchema.safeParse({ ...entry, body_md: "" }).success, false);
    assert.equal(nxmEntrySchema.safeParse({ ...entry, revision: 0 }).success, false);
    assert.equal(nxmEntrySchema.safeParse({ ...entry, confidence: 1.1 }).success, false);
    assert.equal(nxmEntrySchema.safeParse({ ...entry, unknown: "x" }).success, false);
  });

  it("nxmCreateMemoryEntryBodySchema 默认值与反例", () => {
    const parsed = nxmCreateMemoryEntryBodySchema.parse({
      scope_id: "s1",
      type: "project",
      title: "t",
      body_md: "b",
    });
    assert.equal(parsed.summary, "");
    assert.deepEqual(parsed.tags, []);
    assert.deepEqual(parsed.source_refs, []);
    assert.equal(
      nxmCreateMemoryEntryBodySchema.safeParse({ scope_id: "s1", type: "user", title: "", body_md: "b" }).success,
      false,
    );
    assert.equal(
      nxmCreateMemoryEntryBodySchema.safeParse({ scope_id: "s1", type: "user", title: "x".repeat(201), body_md: "b" })
        .success,
      false,
    );
    assert.equal(
      nxmCreateMemoryEntryBodySchema.safeParse({ scope_id: "s1", type: "user", title: "t", body_md: "" }).success,
      false,
    );
    assert.equal(
      nxmCreateMemoryEntryBodySchema.safeParse({ scope_id: "s1", type: "user", title: "t", body_md: "b", zz: 1 })
        .success,
      false,
    );
  });

  it("updateMemoryEntryBodySchema refine 与 revision 校验", () => {
    assert.equal(updateMemoryEntryBodySchema.safeParse({ expected_revision: 1 }).success, false);
    assert.ok(updateMemoryEntryBodySchema.safeParse({ expected_revision: 1, title: "新标题" }).success);
    assert.equal(updateMemoryEntryBodySchema.safeParse({ expected_revision: 0, title: "t" }).success, false);
    assert.equal(updateMemoryEntryBodySchema.safeParse({ expected_revision: 1, zz: 1 }).success, false);
  });

  it("forget / upsert 结果 / 索引", () => {
    assert.equal(forgetEntryBodySchema.parse({ reason: "r" }).mode, "archive");
    assert.equal(forgetEntryBodySchema.safeParse({ reason: "" }).success, false);
    assert.ok(upsertEntryResultSchema.safeParse({ entry, created: true, revision: 1 }).success);
    assert.equal(upsertEntryResultSchema.safeParse({ entry, created: true, revision: 0 }).success, false);
    const index = {
      scope_id: "s1",
      kind: "user",
      content: "# 索引",
      truncated: true,
      token_estimate: 12,
      entry_count: 1,
      generated_at: NOW,
    };
    assert.ok(memoryIndexSchema.safeParse(index).success);
    assert.equal(memoryIndexSchema.safeParse({ ...index, token_estimate: -1 }).success, false);
    assert.equal(memoryIndexSchema.safeParse({ ...index, extra: 1 }).success, false);
  });

  it("search 查询默认值/coerce 与结果", () => {
    const parsed = memorySearchQuerySchema.parse({});
    assert.equal(parsed.query, "");
    assert.equal(parsed.limit, 10);
    assert.equal(memorySearchQuerySchema.parse({ limit: "25" }).limit, 25);
    assert.equal(memorySearchQuerySchema.safeParse({ type: "nope" }).success, false);
    assert.equal(memorySearchQuerySchema.safeParse({ status: "deleted" }).success, false);
    assert.ok(memorySearchResultSchema.safeParse({ scope_id: "s1", items: [entry], total: 1 }).success);
    assert.equal(memorySearchResultSchema.safeParse({ scope_id: "s1", items: [entry], total: -1 }).success, false);
  });

  it("revision / tombstone / access event", () => {
    const revision = {
      id: "rv1",
      entry_id: "e1",
      revision: 1,
      change_reason: "create",
      changed_by: "owner",
      content_hash: "abc",
      created_at: NOW,
    };
    assert.ok(nxmRevisionSchema.safeParse(revision).success);
    assert.equal(nxmRevisionSchema.safeParse({ ...revision, revision: 0 }).success, false);
    const tombstone = {
      id: "tb1",
      scope_id: "s1",
      entry_id: "e1",
      entry_revision: 2,
      reason: "用户要求删除",
      created_at: NOW,
    };
    assert.ok(memoryTombstoneSchema.safeParse(tombstone).success);
    assert.equal(memoryTombstoneSchema.safeParse({ ...tombstone, entry_revision: 0 }).success, false);
    const event = {
      id: "ae1",
      actor_kind: "reviewer",
      actor_id: "a1",
      action: "read",
      scope_id: null,
      entry_id: null,
      result: "denied",
      detail: "reviewer_no_memory",
      created_at: NOW,
    };
    assert.ok(memoryAccessEventSchema.safeParse(event).success);
    assert.equal(memoryAccessEventSchema.safeParse({ ...event, result: "ok" }).success, false);
    assert.equal(memoryAccessEventSchema.safeParse({ ...event, action: "purge" }).success, false);
  });
});

describe("nxm/tools", () => {
  it("6 个工具输入 schema", () => {
    assert.ok(memoryToolIndexInputSchema.safeParse({ scope_id: "s1" }).success);
    assert.ok(memoryToolIndexInputSchema.safeParse({ scope_id: "s1", max_tokens: 100 }).success);
    assert.ok(memoryToolIndexInputSchema.safeParse({ scope_id: "s1", max_tokens: 8000 }).success);
    assert.equal(memoryToolIndexInputSchema.safeParse({ scope_id: "s1", max_tokens: 99 }).success, false);
    assert.equal(memoryToolIndexInputSchema.safeParse({ scope_id: "s1", max_tokens: 8001 }).success, false);
    assert.equal(memoryToolIndexInputSchema.safeParse({ scope_id: "" }).success, false);

    assert.equal(memoryToolSearchInputSchema.parse({ scope_id: "s1" }).limit, 10);
    assert.equal(memoryToolSearchInputSchema.safeParse({ scope_id: "s1", type: "nope" }).success, false);

    assert.ok(memoryToolReadInputSchema.safeParse({ scope_id: "s1", entry_id: "e1" }).success);
    assert.equal(memoryToolReadInputSchema.safeParse({ scope_id: "s1" }).success, false);

    // C8：upsert 不再等于 create。带 entry_id 是更新，必须带 revision。
    assert.notEqual(memoryToolUpsertInputSchema, nxmCreateMemoryEntryBodySchema);
    assert.ok(memoryToolUpsertInputSchema.safeParse({ scope_id: "s", type: "user", title: "t", body_md: "b" }).success);
    assert.ok(memoryToolUpsertInputSchema.safeParse({ scope_id: "s", entry_id: "e", expected_revision: 2, title: "新" }).success);
    assert.equal(memoryToolUpsertInputSchema.safeParse({ scope_id: "s", entry_id: "e", title: "新" }).success, false);
    assert.equal(memoryToolUpsertInputSchema.safeParse({ scope_id: "s", entry_id: "e", expected_revision: 2 }).success, false);
    assert.equal(memoryToolUpsertInputSchema.safeParse({ scope_id: "s", title: "t" }).success, false);
    assert.equal(memoryToolSearchInputSchema.parse({ scope_id: "s" }).offset, 0);
    // 工具定义是唯一来源：名字齐全，JSON Schema 字段和 zod 字段对齐，
    // 模板和 MCP 注册都从这里推，不许再各写一份。
    assert.deepEqual(MEMORY_TOOL_DEFINITIONS.map((d) => d.name).sort(), [...NEXUS_MEMORY_TOOLS].sort());
    const zodFields: Record<string, string[]> = {
      "nexus_memory.index": Object.keys(memoryToolIndexInputSchema.shape),
      "nexus_memory.search": Object.keys(memoryToolSearchInputSchema.shape),
      "nexus_memory.read": Object.keys(memoryToolReadInputSchema.shape),
      "nexus_memory.forget": Object.keys(memoryToolForgetInputSchema.shape),
      "nexus_memory.propose_rule": Object.keys(memoryToolProposeRuleInputSchema.shape),
    };
    for (const def of MEMORY_TOOL_DEFINITIONS) {
      assert.ok(def.description.length > 20, `${def.name} 描述太敷衍`);
      assert.equal((def.input_schema as { additionalProperties?: unknown }).additionalProperties, false);
      const expected = zodFields[def.name];
      if (expected) {
        assert.deepEqual(
          Object.keys((def.input_schema as { properties: object }).properties).sort(),
          [...expected].sort(),
          `${def.name} 的 JSON Schema 和 zod 对不上`,
        );
      }
    }
    assert.deepEqual(memoryToolsForAccess({ read: false, write: false, forget: false }), []);
    assert.ok(!memoryToolsForAccess({ read: true, write: false, forget: false }).includes("nexus_memory.upsert"));
    assert.ok(!memoryToolsForAccess({ read: false, write: true, forget: true }).includes("nexus_memory.search"));
    assert.ok(memoryToolsForAccess({ read: false, write: true, forget: true }).includes("nexus_memory.upsert"));

    assert.equal(
      memoryToolForgetInputSchema.parse({ scope_id: "s1", entry_id: "e1", reason: "r" }).mode,
      "archive",
    );
    assert.equal(
      memoryToolForgetInputSchema.safeParse({ scope_id: "s1", entry_id: "e1", reason: "" }).success,
      false,
    );

    const proposal = memoryToolProposeRuleInputSchema.parse({
      scope_id: "s1",
      title: "规则",
      rationale: "原因",
      proposed_rule: "内容",
    });
    assert.deepEqual(proposal.source_entry_ids, []);
    assert.equal(
      memoryToolProposeRuleInputSchema.safeParse({ scope_id: "s1", title: "规则", rationale: "", proposed_rule: "x" })
        .success,
      false,
    );
  });

  it("工具输出 schema", () => {
    const revision = {
      id: "rv1",
      entry_id: "e1",
      revision: 1,
      change_reason: "create",
      changed_by: "owner",
      content_hash: "abc",
      created_at: NOW,
    };
    assert.ok(memoryReadResultSchema.safeParse({ entry, revisions: [revision] }).success);
    assert.equal(memoryReadResultSchema.safeParse({ entry, revisions: [], x: 1 }).success, false);
    const tombstone = {
      id: "tb1",
      scope_id: "s1",
      entry_id: "e1",
      entry_revision: 2,
      reason: "r",
      created_at: NOW,
    };
    assert.ok(memoryForgetResultSchema.safeParse({ entry_id: "e1", mode: "archive", tombstone: null }).success);
    assert.ok(memoryForgetResultSchema.safeParse({ entry_id: "e1", mode: "delete", tombstone }).success);
    assert.equal(memoryForgetResultSchema.safeParse({ entry_id: "e1", mode: "purge", tombstone: null }).success, false);
    const rule = {
      id: "rp1",
      scope_id: "s1",
      title: "规则",
      rationale: "原因",
      proposed_rule: "内容",
      source_entry_ids: ["e1"],
      status: "pending_approval",
      created_at: NOW,
    };
    assert.ok(memoryRuleProposalSchema.safeParse(rule).success);
    assert.equal(memoryRuleProposalSchema.safeParse({ ...rule, status: "auto" }).success, false);
  });

  it("memoryInjectionSchema 正反例", () => {
    assert.ok(memoryInjectionSchema.safeParse(injection).success);
    assert.ok(memoryInjectionSchema.safeParse({ ...injection, scopes: [scope], memory_enabled: true }).success);
    assert.equal(memoryInjectionSchema.safeParse({ ...injection, token_estimate: -1 }).success, false);
    assert.equal(memoryInjectionSchema.safeParse({ ...injection, degradation_labels: "x" }).success, false);
    assert.equal(memoryInjectionSchema.safeParse({ ...injection, extra: 1 }).success, false);
  });
});

describe("nxm/legacy", () => {
  it("扫描与导入 schema", () => {
    assert.ok(legacyScanBodySchema.safeParse({ paths: ["a.md"] }).success);
    assert.equal(legacyScanBodySchema.safeParse({ paths: [] }).success, false);
    assert.equal(legacyScanBodySchema.safeParse({ paths: ["a.md"], x: 1 }).success, false);

    const candidate = {
      candidate_id: "legacy:abc",
      source_path: "a.md",
      excerpt: "片段",
      suggested_type: "feedback",
      suggested_scope_kind: "project",
      confidence: 0.6,
    };
    assert.ok(legacyCandidateSchema.safeParse(candidate).success);
    assert.equal(legacyCandidateSchema.safeParse({ ...candidate, confidence: 1.5 }).success, false);
    assert.ok(
      legacyScanResultSchema.safeParse({ candidates: [candidate], scanned_files: 1, skipped: [] }).success,
    );
    assert.equal(
      legacyScanResultSchema.safeParse({ candidates: [candidate], scanned_files: -1, skipped: [] }).success,
      false,
    );

    const item = {
      source_path: "a.md",
      type: "project",
      title: "标题",
      body_md: "正文",
    };
    const body = legacyImportBodySchema.parse({ scope_id: "s1", items: [item] });
    assert.equal(body.items[0]?.summary, "");
    assert.deepEqual(body.items[0]?.tags, []);
    assert.equal(legacyImportBodySchema.safeParse({ scope_id: "s1", items: [] }).success, false);
    assert.equal(legacyImportBodySchema.safeParse({ scope_id: "", items: [item] }).success, false);

    assert.ok(legacyImportResultSchema.safeParse({ created: 1, updated: 0, entries: [entry] }).success);
    assert.equal(
      legacyImportResultSchema.safeParse({ created: 1, updated: 0, entries: [entry], x: 1 }).success,
      false,
    );
  });
});

describe("nxm/fresh-eyes", () => {
  it("运行/报告请求体与响应", () => {
    assert.ok(freshEyesRunBodySchema.safeParse({ harness_id: "codex" }).success);
    assert.ok(
      freshEyesRunBodySchema.safeParse({ harness_id: "codex", model: null, effort: "high", workspace_path: null })
        .success,
    );
    assert.equal(freshEyesRunBodySchema.safeParse({ harness_id: "" }).success, false);
    assert.equal(freshEyesRunBodySchema.safeParse({ harness_id: "codex", x: 1 }).success, false);

    const finding = {
      title: "问题",
      category: "logic",
      severity: "high",
      observation: "观察",
    };
    assert.ok(reviewFindingInputSchema.safeParse(finding).success);
    assert.equal(reviewFindingInputSchema.safeParse({ ...finding, severity: "fatal" }).success, false);
    assert.equal(reviewFindingInputSchema.safeParse({ ...finding, observation: "" }).success, false);

    assert.deepEqual(reviewReportBodySchema.parse({ summary: "总结" }).findings, []);
    assert.equal(reviewReportBodySchema.safeParse({ summary: "" }).success, false);

    assert.ok(
      freshEyesRunResponseSchema.safeParse({
        review_run: reviewRun,
        reviewer_agent_id: "a1",
        reviewer_session_id: "se1",
        injection,
      }).success,
    );
    assert.equal(
      freshEyesRunResponseSchema.safeParse({ review_run: reviewRun, reviewer_agent_id: "a1", reviewer_session_id: "se1" })
        .success,
      false,
    );
    assert.ok(reviewReportResponseSchema.safeParse({ review_run: reviewRun }).success);
    assert.equal(reviewReportResponseSchema.safeParse({ review_run: reviewRun, x: 1 }).success, false);
  });
});

describe("nxm 错误码", () => {
  it("7 个新码与 HTTP 状态；旧码仍在", () => {
    const expected: Array<[keyof typeof ERROR_CODES, number]> = [
      ["MEMORY_ENTRY_NOT_FOUND", 404],
      ["MEMORY_SCOPE_NOT_FOUND", 404],
      ["MEMORY_ACCESS_DENIED", 403],
      ["MEMORY_CONFLICT", 409],
      ["MEMORY_TOOL_NOT_FOUND", 404],
      ["MEMORY_TOOL_INVALID", 400],
      ["MEMORY_SENSITIVE_CONTENT", 400],
    ];
    for (const [key, status] of expected) {
      const code = ERROR_CODES[key];
      assert.ok(code.startsWith("NXC-MEMORY-"), `${key} 前缀错误`);
      assert.equal(ERROR_HTTP_STATUS[code], status, `${key} 状态错误`);
    }
    assert.equal(ERROR_CODES.MEMORY_ENTRY_NOT_FOUND, "NXC-MEMORY-ENTRY_NOT_FOUND");
    assert.equal(ERROR_CODES.MEMORY_SCOPE_NOT_FOUND, "NXC-MEMORY-SCOPE_NOT_FOUND");
    assert.equal(ERROR_CODES.MEMORY_ACCESS_DENIED, "NXC-MEMORY-ACCESS_DENIED");
    assert.equal(ERROR_CODES.MEMORY_CONFLICT, "NXC-MEMORY-CONFLICT");
    assert.equal(ERROR_CODES.MEMORY_TOOL_NOT_FOUND, "NXC-MEMORY-TOOL_NOT_FOUND");
    assert.equal(ERROR_CODES.MEMORY_TOOL_INVALID, "NXC-MEMORY-TOOL_INVALID");
    assert.equal(ERROR_CODES.MEMORY_SENSITIVE_CONTENT, "NXC-MEMORY-SENSITIVE_CONTENT");
    assert.equal(ERROR_CODES.MEMORY_NOT_FOUND, "NXC-MEMORY-NOT_FOUND");
    assert.equal(ERROR_CODES.MEMORY_INVALID, "NXC-MEMORY-INVALID");
    assert.equal(ERROR_HTTP_STATUS[ERROR_CODES.MEMORY_NOT_FOUND], 404);
    assert.equal(ERROR_HTTP_STATUS[ERROR_CODES.MEMORY_INVALID], 400);
  });
});
