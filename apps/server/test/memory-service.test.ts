import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES } from "@nexuscore/contracts";
import { HttpError } from "../src/errors.js";
import { MemoryService, containsSensitiveContent, type MemoryActor } from "../src/memory/service.js";

const owner: MemoryActor = { kind: "owner" };
const session: MemoryActor = { kind: "session", id: "s1" };
const agent: MemoryActor = { kind: "agent", id: "a1", missionId: "m1" };
const reviewer: MemoryActor = { kind: "reviewer", id: "r1" };
const DEFAULT_SCOPE = "scope_user_default";

const tempDirs: string[] = [];
const services: MemoryService[] = [];

after(() => {
  for (const service of services) {
    try {
      service.close();
    } catch {
      // 已关闭
    }
  }
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 上偶发占用，不影响断言。
    }
  }
});

/** 新建一个使用临时目录、可控时钟与计数 id 的服务。 */
function makeService(options?: { defaultIndexMaxTokens?: number }): MemoryService {
  const dataDir = mkdtempSync(join(tmpdir(), "nxm-service-"));
  tempDirs.push(dataDir);
  let clock = Date.parse("2026-01-01T00:00:00.000Z");
  let seq = 0;
  const service = new MemoryService({
    dataDir,
    now: () => {
      clock += 1000;
      return new Date(clock).toISOString();
    },
    newId: () => String((seq += 1)).padStart(8, "0"),
    ...(options?.defaultIndexMaxTokens === undefined
      ? {}
      : { defaultIndexMaxTokens: options.defaultIndexMaxTokens }),
  });
  services.push(service);
  return service;
}

/** 断言抛出指定错误码的 HttpError。 */
function expectHttpError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    assert.equal(error instanceof HttpError, true, `期望 HttpError，实际 ${String(error)}`);
    assert.equal((error as HttpError).code, code);
    assert.equal((error as HttpError).status > 0, true);
    return;
  }
  assert.fail(`期望抛出 ${code}`);
}

function upsertBody(over: Record<string, unknown> = {}): any {
  return {
    scope_id: DEFAULT_SCOPE,
    type: "user",
    title: "标题",
    summary: "摘要",
    body_md: "正文内容",
    tags: [],
    source_refs: [],
    ...over,
  };
}

describe("MemoryService 基础与作用域", () => {
  it("1. 默认 scope 与数据库文件位置", () => {
    const service = makeService();
    const scope = service.store.getMemoryScope(DEFAULT_SCOPE);
    assert.equal(scope?.kind, "user");
    assert.equal(scope?.owner, "owner");
    assert.equal(scope?.access_policy, "granted"); // C7：shared 没授权语义，删了；种子 grant 由绑定器发
    assert.equal(service.store.listMemoryScopes().length, 1);
    const dir = tempDirs[tempDirs.length - 1]!;
    assert.equal(existsSync(join(dir, "memory", "memory.sqlite3")), true);
  });

  it("2. scopes / grants 管理与非 owner 拒绝", () => {
    const service = makeService();
    const project = service.createScope(owner, { kind: "project", owner: "owner", name: "项目A" });
    assert.equal(project.access_policy, "granted");
    assert.equal(service.listScopes(owner).length, 2);
    assert.deepEqual(service.listScopes(session), []);

    const grant = service.grantScope(owner, project.id, {
      principal_kind: "session",
      principal_id: "s1",
      can_read: true,
      can_write: false,
      can_forget: false,
    });
    assert.equal(grant.can_read, true);
    assert.equal(grant.can_write, false);
    assert.deepEqual(
      service.listScopes(session).map((s) => s.id),
      [project.id],
    );

    expectHttpError(
      () => service.createScope(session, { kind: "team", owner: "owner", name: "团队" }),
      ERROR_CODES.MEMORY_ACCESS_DENIED,
    );
    expectHttpError(
      () =>
        service.grantScope(session, project.id, {
          principal_kind: "agent",
          principal_id: "a1",
          can_read: true,
          can_write: true,
          can_forget: true,
        }),
      ERROR_CODES.MEMORY_ACCESS_DENIED,
    );
    expectHttpError(() => service.listScopes(reviewer), ERROR_CODES.MEMORY_ACCESS_DENIED);
    expectHttpError(
      () =>
        service.grantScope(owner, "scope_missing", {
          principal_kind: "session",
          principal_id: "s1",
          can_read: true,
          can_write: false,
          can_forget: false,
        }),
      ERROR_CODES.MEMORY_SCOPE_NOT_FOUND,
    );
  });

  it("3. 权限拒绝（T09）：无授权、只读授权、owner_only", () => {
    const service = makeService();
    expectHttpError(() => service.upsertEntry(session, upsertBody()), ERROR_CODES.MEMORY_ACCESS_DENIED);
    expectHttpError(() => service.search(session, DEFAULT_SCOPE, { query: "", limit: 10 }), ERROR_CODES.MEMORY_ACCESS_DENIED);
    const denied = service.store
      .listMemoryAccessEvents({ scopeId: DEFAULT_SCOPE })
      .filter((row) => row.result === "denied");
    assert.equal(denied.length >= 2, true);

    // 只读授权：search 成功，upsert 拒绝。
    service.grantScope(owner, DEFAULT_SCOPE, {
      principal_kind: "session",
      principal_id: "s1",
      can_read: true,
      can_write: false,
      can_forget: false,
    });
    assert.equal(service.search(session, DEFAULT_SCOPE, { query: "", limit: 10 }).total, 0);
    expectHttpError(() => service.upsertEntry(session, upsertBody()), ERROR_CODES.MEMORY_ACCESS_DENIED);
    expectHttpError(
      () => service.forget(session, DEFAULT_SCOPE, "nope", { reason: "x", mode: "archive" }),
      ERROR_CODES.MEMORY_ACCESS_DENIED,
    );

    // owner_only：即使有 grant 也拒绝。
    const locked = service.createScope(owner, {
      kind: "project",
      owner: "owner",
      name: "私密",
      access_policy: "owner_only",
    });
    service.grantScope(owner, locked.id, {
      principal_kind: "session",
      principal_id: "s1",
      can_read: true,
      can_write: true,
      can_forget: true,
    });
    expectHttpError(
      () => service.upsertEntry(session, upsertBody({ scope_id: locked.id })),
      ERROR_CODES.MEMORY_ACCESS_DENIED,
    );
    assert.equal(
      service.store.listMemoryAccessEvents({ scopeId: locked.id }).some((row) => row.detail === "owner_only"),
      true,
    );
  });
});

describe("MemoryService 条目读写", () => {
  it("4. 创建与幂等（T04）", () => {
    const service = makeService();
    const first = service.upsertEntry(
      owner,
      upsertBody({
        title: "部署偏好",
        summary: "使用 pnpm",
        body_md: "在 NexusCore 里统一用 pnpm",
        tags: ["ops", "pnpm"],
        source_refs: ["docs/README.md"],
        confidence: 0.8,
        idempotency_key: "k1",
      }),
    );
    assert.equal(first.created, true);
    assert.equal(first.revision, 1);
    assert.deepEqual(first.entry.tags, ["ops", "pnpm"]);
    assert.deepEqual(first.entry.source_refs, ["docs/README.md"]);
    assert.equal(first.entry.confidence, 0.8);
    assert.equal(first.entry.status, "active");

    const again = service.upsertEntry(
      owner,
      upsertBody({ title: "不同内容", body_md: "不应生效", idempotency_key: "k1" }),
    );
    assert.equal(again.created, false);
    assert.equal(again.entry.id, first.entry.id);
    assert.equal(again.revision, 1);
    assert.equal(again.entry.title, "部署偏好");
    assert.equal(service.readEntry(owner, DEFAULT_SCOPE, first.entry.id).revisions.length, 1);
    assert.equal(
      service.store.listMemoryAccessEvents({ scopeId: DEFAULT_SCOPE }).some((row) => row.detail === "idempotent"),
      true,
    );

    // 其它 scope 同 key 可创建。
    const other = service.createScope(owner, { kind: "project", owner: "owner", name: "项目B" });
    const second = service.upsertEntry(owner, upsertBody({ scope_id: other.id, idempotency_key: "k1" }));
    assert.equal(second.created, true);
  });

  it("5. 更新 CAS（T08）", () => {
    const service = makeService();
    const created = service.upsertEntry(owner, upsertBody({ title: "旧标题" }));
    const updated = service.updateEntry(owner, DEFAULT_SCOPE, created.entry.id, {
      expected_revision: 1,
      title: "新标题",
    });
    assert.equal(updated.created, false);
    assert.equal(updated.revision, 2);
    assert.equal(updated.entry.title, "新标题");

    const read = service.readEntry(owner, DEFAULT_SCOPE, created.entry.id);
    assert.deepEqual(
      read.revisions.map((r) => r.revision),
      [1, 2],
    );

    expectHttpError(
      () => service.updateEntry(owner, DEFAULT_SCOPE, created.entry.id, { expected_revision: 1, title: "再改" }),
      ERROR_CODES.MEMORY_CONFLICT,
    );
    assert.equal(
      service.store
        .listMemoryAccessEvents({ scopeId: DEFAULT_SCOPE })
        .some((row) => row.result === "conflict" && row.detail === "revision_conflict"),
      true,
    );
    expectHttpError(
      () => service.updateEntry(owner, DEFAULT_SCOPE, "missing", { expected_revision: 1, title: "x" }),
      ERROR_CODES.MEMORY_ENTRY_NOT_FOUND,
    );
  });

  it("6. 敏感筛查（T16）：拒绝写入且不落库/不落审计正文", () => {
    const service = makeService();
    const secrets = [
      "sk-abcdefgh1234",
      "Bearer abc.def",
      'password = "hunter2abc"',
      "-----BEGIN RSA PRIVATE KEY-----",
    ];
    for (const secret of secrets) {
      expectHttpError(
        () => service.upsertEntry(owner, upsertBody({ title: secret })),
        ERROR_CODES.MEMORY_SENSITIVE_CONTENT,
      );
      expectHttpError(
        () => service.upsertEntry(owner, upsertBody({ body_md: `前缀 ${secret} 后缀` })),
        ERROR_CODES.MEMORY_SENSITIVE_CONTENT,
      );
    }
    const base = service.upsertEntry(owner, upsertBody({ title: "普通条目" }));
    expectHttpError(
      () => service.updateEntry(owner, DEFAULT_SCOPE, base.entry.id, { expected_revision: 1, body_md: secrets[0]! }),
      ERROR_CODES.MEMORY_SENSITIVE_CONTENT,
    );

    assert.equal(service.store.listMemoryEntries(DEFAULT_SCOPE).length, 1);
    const serialized = JSON.stringify(service.store.listMemoryAccessEvents({ scopeId: DEFAULT_SCOPE, limit: 500 }));
    for (const secret of secrets) assert.equal(serialized.includes(secret), false, `审计泄漏：${secret}`);
    assert.equal(
      service.store
        .listMemoryAccessEvents({ scopeId: DEFAULT_SCOPE, limit: 500 })
        .every((row) => row.detail !== "sensitive_content" || row.result === "denied"),
      true,
    );

    assert.equal(containsSensitiveContent("sk-abcdefgh1234"), true);
    assert.equal(containsSensitiveContent("ghp_abcdefghijklmnopqrstuvwxyz"), true);
    assert.equal(containsSensitiveContent("AKIAIOSFODNN7EXAMPLE"), true);
    assert.equal(containsSensitiveContent("普通文本，没有凭据"), false);
    assert.equal(containsSensitiveContent("sk-短"), false);
  });

  it("7. 索引预算（T07）", () => {
    const service = makeService();
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const created = service.upsertEntry(
        owner,
        upsertBody({
          type: (["user", "project", "feedback", "reference"] as const)[i % 4]!,
          title: `索引条目-${i}`,
          summary: `很长的摘要 ${"x".repeat(300)}`,
          body_md: `正文 ${"y".repeat(500)}`,
        }),
      );
      ids.push(created.entry.id);
    }

    const small = service.index(owner, DEFAULT_SCOPE, { maxTokens: 100 });
    assert.equal(small.truncated, true);
    assert.equal(small.content.length <= 400, true);
    assert.equal(small.token_estimate <= 100, true);
    assert.equal(small.entry_count, 12);

    const full = service.index(owner, DEFAULT_SCOPE, { maxTokens: 8000 });
    assert.equal(full.truncated, false);
    for (let i = 0; i < 12; i += 1) {
      assert.equal(full.content.includes(`索引条目-${i}`), true, `缺条目 ${i}`);
    }

    // 被截断的条目仍可读/可搜。
    const missing = ids.find((id) => !small.content.includes(id.slice(0, 8)));
    assert.notEqual(missing, undefined);
    assert.equal(service.readEntry(owner, DEFAULT_SCOPE, missing!).entry.id, missing);
    const found = service.search(owner, DEFAULT_SCOPE, { query: "索引条目", limit: 50 });
    assert.equal(found.total, 12);
  });

  it("8. search / read：status、query、type、tag 过滤", () => {
    const service = makeService();
    const a = service.upsertEntry(
      owner,
      upsertBody({ type: "project", title: "部署手册", summary: "", body_md: "步骤", tags: ["ops"] }),
    );
    const b = service.upsertEntry(
      owner,
      upsertBody({ type: "reference", title: "链接", summary: "", body_md: "正文含部署字样", tags: ["dev", "ops"] }),
    );
    service.forget(owner, DEFAULT_SCOPE, b.entry.id, { reason: "过期", mode: "archive" });

    const active = service.search(owner, DEFAULT_SCOPE, { query: "部署", limit: 50 });
    assert.deepEqual(
      active.items.map((e) => e.id),
      [a.entry.id],
    );
    assert.equal(active.total, 1);

    const archived = service.search(owner, DEFAULT_SCOPE, { query: "部署", status: "archived", limit: 50 });
    assert.deepEqual(
      archived.items.map((e) => e.id),
      [b.entry.id],
    );

    assert.equal(service.search(owner, DEFAULT_SCOPE, { query: "", type: "reference", status: "archived", limit: 50 }).total, 1);
    assert.equal(service.search(owner, DEFAULT_SCOPE, { query: "", tag: "ops", limit: 50 }).total, 1);

    const read = service.readEntry(owner, DEFAULT_SCOPE, a.entry.id);
    assert.equal(read.entry.title, "部署手册");
    assert.deepEqual(
      read.revisions.map((r) => r.revision),
      [1],
    );
    expectHttpError(() => service.readEntry(owner, DEFAULT_SCOPE, "missing"), ERROR_CODES.MEMORY_ENTRY_NOT_FOUND);
  });
});

describe("MemoryService 遗忘与视图", () => {
  it("9. 归档（forget archive）可恢复", () => {
    const service = makeService();
    const created = service.upsertEntry(owner, upsertBody({ title: "待归档" }));
    const result = service.forget(owner, DEFAULT_SCOPE, created.entry.id, { reason: "过期", mode: "archive" });
    assert.equal(result.mode, "archive");
    assert.equal(result.tombstone, null);

    const row = service.store.getMemoryEntry(created.entry.id);
    assert.equal(row?.status, "archived");
    assert.equal(Number(row?.revision), 2);
    assert.equal(service.search(owner, DEFAULT_SCOPE, { query: "待归档", limit: 10 }).total, 0);
    assert.equal(service.index(owner, DEFAULT_SCOPE).entry_count, 0);
    assert.equal(
      service.search(owner, DEFAULT_SCOPE, { query: "待归档", status: "archived", limit: 10 }).total,
      1,
    );

    const restored = service.updateEntry(owner, DEFAULT_SCOPE, created.entry.id, {
      expected_revision: 2,
      status: "active",
    });
    assert.equal(restored.entry.status, "active");
    assert.equal(service.search(owner, DEFAULT_SCOPE, { query: "待归档", limit: 10 }).total, 1);
  });

  it("10. 删除与防复活（T12）", () => {
    const service = makeService();
    const created = service.upsertEntry(owner, upsertBody({ title: "要删除", idempotency_key: "del1" }));
    const result = service.forget(owner, DEFAULT_SCOPE, created.entry.id, {
      reason: "用户要求删除",
      mode: "delete",
    });
    assert.equal(result.mode, "delete");
    assert.equal(result.tombstone?.entry_revision, 1);
    assert.equal(result.tombstone?.reason, "用户要求删除");
    assert.equal("idempotency_key" in (result.tombstone as object), false);

    assert.equal(service.store.getMemoryEntry(created.entry.id), undefined);
    const tomb = service.store.findLatestTombstone(DEFAULT_SCOPE, created.entry.id);
    assert.equal(tomb?.idempotency_key, "del1");
    assert.equal(service.search(owner, DEFAULT_SCOPE, { query: "要删除", limit: 10 }).total, 0);
    assert.equal(service.index(owner, DEFAULT_SCOPE).entry_count, 0);
    expectHttpError(
      () => service.readEntry(owner, DEFAULT_SCOPE, created.entry.id),
      ERROR_CODES.MEMORY_ENTRY_NOT_FOUND,
    );

    expectHttpError(
      () => service.upsertEntry(owner, upsertBody({ title: "复活", idempotency_key: "del1" })),
      ERROR_CODES.MEMORY_CONFLICT,
    );
    const fresh = service.upsertEntry(owner, upsertBody({ title: "新条目", idempotency_key: "del2" }));
    assert.equal(fresh.created, true);
  });

  it("11. Markdown 视图：生成、删除与重建", () => {
    const service = makeService();
    const dir = tempDirs[tempDirs.length - 1]!;
    const scopeDir = join(dir, "memory", "views", DEFAULT_SCOPE);
    const memoryFile = join(scopeDir, "MEMORY.md");

    const keep = service.upsertEntry(owner, upsertBody({ title: "保留条目", body_md: "保留正文", tags: ["keep"] }));
    const arch = service.upsertEntry(owner, upsertBody({ title: "归档条目" }));
    const del = service.upsertEntry(owner, upsertBody({ title: "删除条目" }));

    assert.equal(existsSync(memoryFile), true);
    let memoryText = readFileSync(memoryFile, "utf8");
    assert.equal(memoryText.includes(`# Memory Index — 用户 (${DEFAULT_SCOPE})`), true);
    assert.equal(memoryText.includes("保留条目"), true);

    const topic = readFileSync(join(scopeDir, "topics", `${keep.entry.id}.md`), "utf8");
    assert.equal(topic.includes("# 保留条目"), true);
    assert.equal(topic.includes("保留正文"), true);
    assert.equal(topic.includes("- type: user"), true);
    assert.equal(topic.includes("- revision: 1"), true);
    assert.equal(topic.includes("- tags: keep"), true);

    service.forget(owner, DEFAULT_SCOPE, arch.entry.id, { reason: "归档", mode: "archive" });
    assert.equal(existsSync(join(scopeDir, "topics", `${arch.entry.id}.md`)), false);
    service.forget(owner, DEFAULT_SCOPE, del.entry.id, { reason: "删除", mode: "delete" });
    assert.equal(existsSync(join(scopeDir, "topics", `${del.entry.id}.md`)), false);
    memoryText = readFileSync(memoryFile, "utf8");
    assert.equal(memoryText.includes("归档条目"), false);
    assert.equal(memoryText.includes("删除条目"), false);

    // 手动删除 views 后可完整重建。
    rmSync(join(dir, "memory", "views"), { recursive: true, force: true });
    assert.equal(existsSync(memoryFile), false);
    service.rebuildViews(DEFAULT_SCOPE);
    assert.equal(existsSync(memoryFile), true);
    assert.equal(readFileSync(memoryFile, "utf8").includes("保留条目"), true);
    assert.equal(existsSync(join(scopeDir, "topics", `${keep.entry.id}.md`)), true);

    // index 调用后 MEMORY.md 刷新。
    service.index(owner, DEFAULT_SCOPE, { maxTokens: 8000 });
    assert.equal(readFileSync(memoryFile, "utf8").includes("保留条目"), true);
  });

  it("12. propose_rule 只生成待审批提案", () => {
    const service = makeService();
    const created = service.upsertEntry(owner, upsertBody({ title: "偏好" }));
    const proposal = service.proposeRule(owner, {
      scope_id: DEFAULT_SCOPE,
      title: "总是使用 pnpm",
      rationale: "多次确认",
      proposed_rule: "在 NexusCore 中统一使用 pnpm",
      source_entry_ids: [created.entry.id],
    });
    assert.equal(proposal.status, "pending_approval");
    assert.deepEqual(proposal.source_entry_ids, [created.entry.id]);
    assert.equal(service.store.listMemoryRuleProposals(DEFAULT_SCOPE).length, 1);
    assert.equal(service.store.listMemoryEntries(DEFAULT_SCOPE).length, 1);

    const viaTool = service.invokeTool(owner, "nexus_memory.propose_rule", {
      scope_id: DEFAULT_SCOPE,
      title: "第二条",
      rationale: "理由",
      proposed_rule: "规则",
      source_entry_ids: [],
    }) as { status: string; source_entry_ids: string[] };
    assert.equal(viaTool.status, "pending_approval");
    assert.deepEqual(viaTool.source_entry_ids, []);
    assert.equal(service.store.listMemoryRuleProposals(DEFAULT_SCOPE).length, 2);
  });

  it("13. invokeTool：6 个工具、未知工具、非法参数、reviewer 拒绝", () => {
    const service = makeService();
    const upserted = service.invokeTool(owner, "nexus_memory.upsert", upsertBody({ title: "工具写入" })) as {
      entry: { id: string };
      created: boolean;
    };
    assert.equal(upserted.created, true);
    const entryId = upserted.entry.id;

    const index = service.invokeTool(owner, "nexus_memory.index", { scope_id: DEFAULT_SCOPE }) as {
      entry_count: number;
    };
    assert.equal(index.entry_count, 1);

    const searched = service.invokeTool(owner, "nexus_memory.search", { scope_id: DEFAULT_SCOPE }) as {
      total: number;
    };
    assert.equal(searched.total, 1);

    const read = service.invokeTool(owner, "nexus_memory.read", {
      scope_id: DEFAULT_SCOPE,
      entry_id: entryId,
    }) as { entry: { id: string }; revisions: unknown[] };
    assert.equal(read.entry.id, entryId);
    assert.equal(read.revisions.length, 1);

    service.invokeTool(owner, "nexus_memory.propose_rule", {
      scope_id: DEFAULT_SCOPE,
      title: "提案",
      rationale: "理由",
      proposed_rule: "规则",
      source_entry_ids: [],
    });

    const forgotten = service.invokeTool(owner, "nexus_memory.forget", {
      scope_id: DEFAULT_SCOPE,
      entry_id: entryId,
      reason: "工具遗忘",
      mode: "archive",
    }) as { mode: string };
    assert.equal(forgotten.mode, "archive");

    expectHttpError(() => service.invokeTool(owner, "nexus_memory.nope", {}), ERROR_CODES.MEMORY_TOOL_NOT_FOUND);
    expectHttpError(
      () => service.invokeTool(owner, "nexus_memory.read", { scope_id: DEFAULT_SCOPE }),
      ERROR_CODES.MEMORY_TOOL_INVALID,
    );

    for (const [tool, input] of [
      ["nexus_memory.index", { scope_id: DEFAULT_SCOPE }],
      ["nexus_memory.search", { scope_id: DEFAULT_SCOPE }],
      ["nexus_memory.read", { scope_id: DEFAULT_SCOPE, entry_id: entryId }],
      ["nexus_memory.upsert", upsertBody()],
      ["nexus_memory.forget", { scope_id: DEFAULT_SCOPE, entry_id: entryId, reason: "x", mode: "archive" }],
      [
        "nexus_memory.propose_rule",
        { scope_id: DEFAULT_SCOPE, title: "t", rationale: "r", proposed_rule: "p", source_entry_ids: [] },
      ],
    ] as const) {
      expectHttpError(() => service.invokeTool(reviewer, tool, input), ERROR_CODES.MEMORY_ACCESS_DENIED);
    }
    assert.equal(
      service.store
        .listMemoryAccessEvents({ scopeId: DEFAULT_SCOPE, limit: 500 })
        .some((row) => row.result === "denied" && row.detail === "reviewer_no_memory"),
      true,
    );
  });

  it("14. 审计事件：结果齐全、不含正文、limit 与倒序", () => {
    const service = makeService();
    service.upsertEntry(owner, upsertBody({ title: "唯一标题-审计", body_md: "唯一正文-审计" }));
    expectHttpError(() => service.upsertEntry(session, upsertBody()), ERROR_CODES.MEMORY_ACCESS_DENIED);
    expectHttpError(() => service.readEntry(owner, DEFAULT_SCOPE, "missing-id"), ERROR_CODES.MEMORY_ENTRY_NOT_FOUND);
    const conflict = service.upsertEntry(owner, upsertBody({ idempotency_key: "ck1" }));
    expectHttpError(
      () => service.updateEntry(owner, DEFAULT_SCOPE, conflict.entry.id, { expected_revision: 9, title: "x" }),
      ERROR_CODES.MEMORY_CONFLICT,
    );

    const events = service.store.listMemoryAccessEvents({ scopeId: DEFAULT_SCOPE, limit: 500 });
    const results = new Set(events.map((row) => row.result));
    for (const result of ["allowed", "denied", "not_found", "conflict"]) {
      assert.equal(results.has(result), true, `缺审计结果 ${result}`);
    }
    const serialized = JSON.stringify(events);
    assert.equal(serialized.includes("唯一标题-审计"), false);
    assert.equal(serialized.includes("唯一正文-审计"), false);

    const limited = service.store.listMemoryAccessEvents({ scopeId: DEFAULT_SCOPE, limit: 2 });
    assert.equal(limited.length, 2);
    assert.deepEqual(
      limited.map((row) => row.id),
      events.slice(0, 2).map((row) => row.id),
    );
    for (const row of events) {
      assert.equal(row.detail === null || row.detail.length <= 200, true);
    }
  });

  it("15. 重启恢复（T17）", () => {
    const service = makeService();
    const dir = tempDirs[tempDirs.length - 1]!;
    const active = service.upsertEntry(owner, upsertBody({ title: "活跃条目" }));
    const archived = service.upsertEntry(owner, upsertBody({ title: "归档条目" }));
    const deleted = service.upsertEntry(owner, upsertBody({ title: "删除条目", idempotency_key: "rk1" }));
    service.forget(owner, DEFAULT_SCOPE, archived.entry.id, { reason: "归档", mode: "archive" });
    service.forget(owner, DEFAULT_SCOPE, deleted.entry.id, { reason: "删除", mode: "delete" });
    const eventCount = service.store.listMemoryAccessEvents({ scopeId: DEFAULT_SCOPE, limit: 500 }).length;
    service.close();

    const reopened = new MemoryService({ dataDir: dir });
    services.push(reopened);
    assert.equal(reopened.store.listMemoryScopes().filter((s) => s.id === DEFAULT_SCOPE).length, 1);
    assert.equal(reopened.store.getMemoryEntry(active.entry.id)?.title, "活跃条目");
    assert.equal(reopened.store.getMemoryEntry(archived.entry.id)?.status, "archived");
    assert.equal(reopened.store.getMemoryEntry(deleted.entry.id), undefined);
    assert.equal(reopened.store.findLatestTombstone(DEFAULT_SCOPE, deleted.entry.id)?.idempotency_key, "rk1");
    assert.equal(reopened.store.listMemoryAccessEvents({ scopeId: DEFAULT_SCOPE, limit: 500 }).length, eventCount);
    assert.equal(reopened.readEntry(owner, DEFAULT_SCOPE, active.entry.id).revisions.length, 1);
    assert.equal(
      existsSync(join(dir, "memory", "views", DEFAULT_SCOPE, "topics", `${active.entry.id}.md`)),
      true,
    );
    assert.equal(
      readFileSync(join(dir, "memory", "views", DEFAULT_SCOPE, "MEMORY.md"), "utf8").includes("活跃条目"),
      true,
    );
  });
});
