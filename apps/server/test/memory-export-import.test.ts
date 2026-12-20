// CT5-BE-02：记忆导出/导入 + 规则提案列表/人工审批 + 授权列表（DTO/HTTP + owner 权限）。
// 真实 HTTP + 临时 dataDir；各 worker 关闭；记忆时钟可控。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ERROR_CODES,
  memoryExportSchema,
  memoryImportResponseSchema,
  memoryRuleProposalListResponseSchema,
  memoryRuleProposalResponseSchema,
  memoryScopeGrantsResponseSchema,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { HttpError } from "../src/errors.js";

const TOKEN = "test-token";
const USER_SCOPE = "scope_user_default";
const roots: string[] = [];
const booted: AppHandle[] = [];

after(async () => {
  for (const app of booted) {
    try {
      await app.close();
    } catch {
      // 已由用例内显式关闭过，忽略二次关闭错误。
    }
  }
  booted.length = 0;
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 个别临时目录仍被占用时不让清理拖垮整组。
    }
  }
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Booted {
  app: AppHandle;
  base: string;
  dir: string;
}

async function boot(): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct5-memory-"));
  roots.push(dir);
  const now = (): string => "2026-03-03T00:00:00.000Z";
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxm: { memory: { now } },
      nxmAutomation: { startWorker: false },
    },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");

  const originalClose = app.close.bind(app);
  let closed = false;
  app.close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await originalClose();
  };
  booted.push(app);
  return { app, base: `http://127.0.0.1:${address.port}`, dir };
}

async function api(
  b: Booted,
  method: string,
  path: string,
  options: { body?: unknown; token?: string | null; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token !== null) headers["authorization"] = `Bearer ${options.token ?? TOKEN}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const response = await fetch(`${b.base}${path}`, init);
  return { status: response.status, json: (await response.json()) as Json };
}

function errorCode(json: Json): string {
  return json.error.code as string;
}

function expectHttpError(fn: () => unknown, code: string, status?: number): void {
  try {
    fn();
  } catch (error) {
    assert.equal(error instanceof HttpError, true, `期望 HttpError，实际 ${String(error)}`);
    const httpError = error as HttpError;
    assert.equal(httpError.code, code);
    if (status !== undefined) assert.equal(httpError.status, status);
    return;
  }
  assert.fail(`期望抛出 ${code}`);
}

async function createScope(b: Booted, name = "CT5 记忆作用域"): Promise<string> {
  const res = await api(b, "POST", "/api/v1/memory/scopes", {
    body: { kind: "project", owner: "owner", name, access_policy: "granted" },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.scope.id as string;
}

function entryBody(scopeId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope_id: scopeId,
    type: "project",
    title: "记忆条目",
    summary: "摘要",
    body_md: "正文内容。",
    tags: ["ct5"],
    ...overrides,
  };
}

async function createEntry(
  b: Booted,
  scopeId: string,
  overrides: Record<string, unknown> = {},
): Promise<Json> {
  const res = await api(b, "POST", `/api/v1/memory/scopes/${scopeId}/entries`, {
    body: entryBody(scopeId, overrides),
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.entry as Json;
}

describe("CT5-BE-02 记忆导出/导入/规则提案/授权列表", () => {
  it("1. 导出：scope 含 active + archived 条目，schema 通过；未知 scope 404", async () => {
    const b = await boot();
    try {
      const scopeId = await createScope(b, "导出作用域");
      const active = await createEntry(b, scopeId, {
        title: "导出条目甲",
        summary: "甲摘要",
        body_md: "甲的正文",
        tags: ["导出", "甲"],
      });
      const archived = await createEntry(b, scopeId, {
        title: "导出条目乙",
        type: "feedback",
        summary: "乙摘要",
        body_md: "乙的正文",
      });
      const forgot = await api(
        b,
        "POST",
        `/api/v1/memory/scopes/${scopeId}/entries/${archived.id as string}/forget`,
        { body: { reason: "过时归档", mode: "archive" } },
      );
      assert.equal(forgot.status, 200, JSON.stringify(forgot.json));
      assert.equal(forgot.json.mode, "archive");

      const res = await api(b, "GET", `/api/v1/memory/scopes/${scopeId}/export`);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const exported = memoryExportSchema.parse(res.json);
      assert.equal(exported.schema_version, 1);
      assert.equal(exported.exported_at, "2026-03-03T00:00:00.000Z");
      assert.equal(exported.scope.id, scopeId);
      assert.equal(exported.scope.kind, "project");
      assert.equal(exported.scope.name, "导出作用域");
      assert.equal(exported.entries.length, 2);
      const ids = exported.entries.map((entry) => entry.id).sort();
      assert.deepEqual(ids, [active.id as string, archived.id as string].sort());
      assert.ok(exported.entries.every((entry) => entry.scope_id === scopeId));
      const activeView = exported.entries.find((entry) => entry.id === active.id)!;
      const archivedView = exported.entries.find((entry) => entry.id === archived.id)!;
      assert.equal(activeView.status, "active");
      assert.equal(activeView.revision, 1);
      assert.deepEqual(activeView.tags, ["导出", "甲"]);
      assert.equal(activeView.body_md, "甲的正文");
      assert.equal(archivedView.status, "archived");
      assert.equal(archivedView.revision, 2);
      assert.equal(archivedView.type, "feedback");

      const missing = await api(b, "GET", "/api/v1/memory/scopes/scope_nope/export");
      assert.equal(missing.status, 404);
      assert.equal(errorCode(missing.json), ERROR_CODES.MEMORY_SCOPE_NOT_FOUND);
    } finally {
      await b.app.close();
    }
  });

  it("2. 导入新建：覆写 scope_id、保留幂等键/change_reason；再次同 body → updated 2 且条数不变", async () => {
    const b = await boot();
    try {
      const scopeId = await createScope(b, "导入目标作用域");
      const entries = [
        {
          scope_id: scopeId,
          type: "project",
          title: "导入条目甲",
          summary: "甲摘要",
          body_md: "甲的导入正文",
          tags: ["导入", "甲"],
          source_refs: ["src:a"],
          idempotency_key: "imp-1",
          change_reason: "批量导入",
        },
        {
          // scope_id 故意写成用户默认作用域：服务端必须覆写为 target_scope_id。
          scope_id: USER_SCOPE,
          type: "feedback",
          title: "导入条目乙",
          summary: "乙摘要",
          body_md: "乙的导入正文",
          tags: ["导入", "乙"],
          idempotency_key: "imp-2",
        },
      ];

      const first = await api(b, "POST", "/api/v1/memory/import", {
        body: { target_scope_id: scopeId, entries },
      });
      assert.equal(first.status, 200, JSON.stringify(first.json));
      const firstParsed = memoryImportResponseSchema.parse(first.json);
      assert.equal(firstParsed.created, 2);
      assert.equal(firstParsed.updated, 0);
      assert.equal(firstParsed.skipped, 0);
      assert.equal(firstParsed.entries.length, 2);
      assert.ok(firstParsed.entries.every((entry) => entry.scope_id === scopeId));
      assert.equal(new Set(firstParsed.entries.map((entry) => entry.id)).size, 2);
      assert.equal(b.app.memory.store.listMemoryEntries(scopeId).length, 2);
      // 目标作用域覆盖生效：默认用户作用域不应出现导入条目。
      assert.equal(
        b.app.memory.store.listMemoryEntries(USER_SCOPE).some((row) => row.title === "导入条目乙"),
        false,
      );
      // 幂等键与 change_reason 保留。
      const storedA = b.app.memory.store.findEntryByIdempotency(scopeId, "imp-1");
      const storedB = b.app.memory.store.findEntryByIdempotency(scopeId, "imp-2");
      assert.ok(storedA !== undefined);
      assert.ok(storedB !== undefined);
      const revisionsA = b.app.memory.store.listMemoryRevisions(storedA!.id);
      assert.equal(revisionsA.length, 1);
      assert.equal(revisionsA[0]?.change_reason, "批量导入");
      // 索引 / 搜索可见。
      const index = await api(b, "GET", `/api/v1/memory/scopes/${scopeId}/index`);
      assert.equal(index.status, 200, JSON.stringify(index.json));
      assert.ok((index.json.content as string).includes("导入条目甲"));
      assert.ok((index.json.content as string).includes("导入条目乙"));
      const found = b.app.memory.search({ kind: "owner" }, scopeId, { query: "导入条目", limit: 10 });
      assert.equal(found.total, 2);

      // 再次导入同一 body（含相同 idempotency_key）：全部走幂等更新，不新增条目。
      const second = await api(b, "POST", "/api/v1/memory/import", {
        body: { target_scope_id: scopeId, entries },
      });
      assert.equal(second.status, 200, JSON.stringify(second.json));
      const secondParsed = memoryImportResponseSchema.parse(second.json);
      assert.equal(secondParsed.created, 0);
      assert.equal(secondParsed.updated, 2);
      assert.equal(secondParsed.skipped, 0);
      assert.equal(secondParsed.entries.length, 2);
      assert.deepEqual(
        secondParsed.entries.map((entry) => entry.id).sort(),
        firstParsed.entries.map((entry) => entry.id).sort(),
      );
      assert.equal(b.app.memory.store.listMemoryEntries(scopeId).length, 2);
    } finally {
      await b.app.close();
    }
  });

  it("3. 导入跳过：敏感内容与命中 tombstone 幂等键逐条 skipped++，其余正常写入；未知目标 404", async () => {
    const b = await boot();
    try {
      const scopeId = await createScope(b, "导入跳过作用域");
      // 先写入并删除一条，留下 tombstone（携带 idempotency_key）。
      const doomed = await createEntry(b, scopeId, {
        title: "将被删除的条目",
        body_md: "稍后带墓碑删除。",
        idempotency_key: "tomb-key",
      });
      const forgotten = await api(
        b,
        "POST",
        `/api/v1/memory/scopes/${scopeId}/entries/${doomed.id as string}/forget`,
        { body: { reason: "彻底删除", mode: "delete" } },
      );
      assert.equal(forgotten.status, 200, JSON.stringify(forgotten.json));
      assert.equal(forgotten.json.mode, "delete");
      assert.ok(forgotten.json.tombstone !== null);
      assert.equal(b.app.memory.store.listMemoryEntries(scopeId).length, 0);

      const entries = [
        {
          scope_id: scopeId,
          type: "project",
          title: "正常条目一",
          body_md: "正常正文一",
          idempotency_key: "ok-1",
        },
        {
          scope_id: scopeId,
          type: "reference",
          title: "敏感条目",
          body_md: "这里的密钥是 sk-abcdefgh1234 不应写入",
          idempotency_key: "bad-sensitive",
        },
        {
          scope_id: scopeId,
          type: "project",
          title: "复活被遗忘条目",
          body_md: "试图复用 tombstone 的幂等键",
          idempotency_key: "tomb-key",
        },
        {
          scope_id: scopeId,
          type: "feedback",
          title: "正常条目二",
          body_md: "正常正文二",
          idempotency_key: "ok-2",
        },
      ];

      const res = await api(b, "POST", "/api/v1/memory/import", {
        body: { target_scope_id: scopeId, entries },
      });
      // 批量容错：不抛 400/409。
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const parsed = memoryImportResponseSchema.parse(res.json);
      assert.equal(parsed.created, 2);
      assert.equal(parsed.updated, 0);
      assert.equal(parsed.skipped, 2);
      assert.equal(parsed.entries.length, 2);
      assert.deepEqual(
        parsed.entries.map((entry) => entry.title).sort(),
        ["正常条目一", "正常条目二"],
      );
      assert.equal(b.app.memory.store.listMemoryEntries(scopeId).length, 2);
      assert.ok(b.app.memory.store.findEntryByIdempotency(scopeId, "ok-1") !== undefined);
      assert.ok(b.app.memory.store.findEntryByIdempotency(scopeId, "ok-2") !== undefined);
      assert.equal(b.app.memory.store.findEntryByIdempotency(scopeId, "tomb-key"), undefined);
      assert.equal(b.app.memory.store.findEntryByIdempotency(scopeId, "bad-sensitive"), undefined);
      // 敏感正文绝不落库。
      const dump = JSON.stringify(b.app.memory.store.listMemoryEntries(scopeId));
      assert.equal(dump.includes("sk-abcdefgh1234"), false);

      // 不存在目标 scope → 404 MEMORY_SCOPE_NOT_FOUND。
      const missing = await api(b, "POST", "/api/v1/memory/import", {
        body: {
          target_scope_id: "scope_nope",
          entries: [
            {
              scope_id: "scope_nope",
              type: "project",
              title: "任意",
              body_md: "任意正文",
            },
          ],
        },
      });
      assert.equal(missing.status, 404);
      assert.equal(errorCode(missing.json), ERROR_CODES.MEMORY_SCOPE_NOT_FOUND);
    } finally {
      await b.app.close();
    }
  });

  it("4. 规则提案：列表含 pending；approve/reject 生效；重复处置 409；未知 404；非 owner 403", async () => {
    const b = await boot();
    try {
      const scopeId = await createScope(b, "规则提案作用域");
      // C8：依据条目必须真在这个作用域里，编的 id 会被拒。
      const evidence = b.app.memory.upsertEntry({ kind: "owner" }, {
        scope_id: scopeId, type: "feedback", title: "依据", summary: "", body_md: "绕过服务层出过事",
        tags: [], source_refs: [],
      }).entry;

      // 提案一：经工具桥 propose_rule。
      const proposed = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.propose_rule", {
        body: {
          scope_id: scopeId,
          title: "写路径唯一",
          rationale: "避免绕过服务层",
          proposed_rule: "记忆写路径只经 MemoryService",
          source_entry_ids: [evidence.id],
        },
      });
      assert.equal(proposed.status, 200, JSON.stringify(proposed.json));
      const p1 = proposed.json;
      assert.equal(p1.status, "pending_approval");

      // 提案二、三：经服务（owner）。
      const p2 = b.app.memory.proposeRule(
        { kind: "owner" },
        {
          scope_id: scopeId,
          title: "敏感内容不落库",
          rationale: "安全基线",
          proposed_rule: "写入前统一做敏感筛查",
          source_entry_ids: [],
        },
      );
      const p3 = b.app.memory.proposeRule(
        { kind: "owner" },
        {
          scope_id: scopeId,
          title: "待人工审批",
          rationale: "仅 owner 可处置",
          proposed_rule: "非 owner 不得审批",
          source_entry_ids: [],
        },
      );
      assert.equal(p2.status, "pending_approval");
      assert.equal(p3.status, "pending_approval");

      const list = await api(b, "GET", `/api/v1/memory/scopes/${scopeId}/rule-proposals`);
      assert.equal(list.status, 200, JSON.stringify(list.json));
      const listed = memoryRuleProposalListResponseSchema.parse(list.json);
      assert.equal(listed.proposals.length, 3);
      assert.ok(listed.proposals.every((item) => item.status === "pending_approval"));
      assert.ok(listed.proposals.some((item) => item.id === p1.id));
      const listedP1 = listed.proposals.find((item) => item.id === p1.id)!;
      assert.equal(listedP1.title, "写路径唯一");
      assert.deepEqual(listedP1.source_entry_ids, [evidence.id]);

      // 批准提案一。
      const approved = await api(b, "POST", `/api/v1/memory/rule-proposals/${p1.id as string}/respond`, {
        body: { decision: "approve" },
      });
      assert.equal(approved.status, 200, JSON.stringify(approved.json));
      const approvedParsed = memoryRuleProposalResponseSchema.parse(approved.json);
      assert.equal(approvedParsed.proposal.id, p1.id);
      assert.equal(approvedParsed.proposal.status, "approved");

      // 再次 respond（approve 或 reject）→ 409 MEMORY_CONFLICT。
      const again = await api(b, "POST", `/api/v1/memory/rule-proposals/${p1.id as string}/respond`, {
        body: { decision: "approve" },
      });
      assert.equal(again.status, 409);
      assert.equal(errorCode(again.json), ERROR_CODES.MEMORY_CONFLICT);
      const againReject = await api(b, "POST", `/api/v1/memory/rule-proposals/${p1.id as string}/respond`, {
        body: { decision: "reject" },
      });
      assert.equal(againReject.status, 409);
      assert.equal(errorCode(againReject.json), ERROR_CODES.MEMORY_CONFLICT);

      // 拒绝提案二。
      const rejected = await api(b, "POST", `/api/v1/memory/rule-proposals/${p2.id}/respond`, {
        body: { decision: "reject" },
      });
      assert.equal(rejected.status, 200, JSON.stringify(rejected.json));
      assert.equal(memoryRuleProposalResponseSchema.parse(rejected.json).proposal.status, "rejected");
      assert.equal(b.app.memory.store.getMemoryRuleProposal(p2.id)?.status, "rejected");

      // 不存在 id → 404 MEMORY_NOT_FOUND；非法 body → 400。
      const missing = await api(b, "POST", "/api/v1/memory/rule-proposals/prop_nope/respond", {
        body: { decision: "approve" },
      });
      assert.equal(missing.status, 404);
      assert.equal(errorCode(missing.json), ERROR_CODES.MEMORY_NOT_FOUND);
      const invalidBody = await api(b, "POST", `/api/v1/memory/rule-proposals/${p3.id}/respond`, {
        body: { decision: "maybe" },
      });
      assert.equal(invalidBody.status, 400);
      assert.equal(errorCode(invalidBody.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);

      // 非 owner actor 直接调 service → 403 MEMORY_ACCESS_DENIED，状态保持 pending_approval。
      const sessionActor = { kind: "session" as const, id: "sess-no-grant" };
      expectHttpError(
        () => b.app.memory.respondRuleProposal(sessionActor, p3.id, { decision: "approve" }),
        ERROR_CODES.MEMORY_ACCESS_DENIED,
        403,
      );
      expectHttpError(
        () => b.app.memory.listRuleProposals(sessionActor, scopeId),
        ERROR_CODES.MEMORY_ACCESS_DENIED,
        403,
      );
      assert.equal(b.app.memory.store.getMemoryRuleProposal(p3.id)?.status, "pending_approval");
      const audit = b.app.memory.store.listMemoryAccessEvents({
        actorKind: "session",
        actorId: "sess-no-grant",
      });
      assert.ok(audit.some((row) => row.result === "denied" && row.detail === "owner_only"));

      // 最终列表：p1 approved / p2 rejected / p3 pending_approval。
      const finalList = memoryRuleProposalListResponseSchema.parse(
        (await api(b, "GET", `/api/v1/memory/scopes/${scopeId}/rule-proposals`)).json,
      );
      const statusById = new Map(finalList.proposals.map((item) => [item.id, item.status]));
      assert.equal(statusById.get(p1.id), "approved");
      assert.equal(statusById.get(p2.id), "rejected");
      assert.equal(statusById.get(p3.id), "pending_approval");

      // 不存在作用域的提案列表 → 404 MEMORY_SCOPE_NOT_FOUND。
      const missingScope = await api(b, "GET", "/api/v1/memory/scopes/scope_nope/rule-proposals");
      assert.equal(missingScope.status, 404);
      assert.equal(errorCode(missingScope.json), ERROR_CODES.MEMORY_SCOPE_NOT_FOUND);
    } finally {
      await b.app.close();
    }
  });

  it("5. 授权列表：owner grant 一条 session → GET grants 含该 grant；未知 scope 404", async () => {
    const b = await boot();
    try {
      const scopeId = await createScope(b, "授权列表作用域");
      const granted = await api(b, "POST", `/api/v1/memory/scopes/${scopeId}/grants`, {
        body: {
          principal_kind: "session",
          principal_id: "sess-granted",
          can_read: true,
          can_write: true,
          can_forget: false,
        },
      });
      assert.equal(granted.status, 201, JSON.stringify(granted.json));

      const res = await api(b, "GET", `/api/v1/memory/scopes/${scopeId}/grants`);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const parsed = memoryScopeGrantsResponseSchema.parse(res.json);
      assert.equal(parsed.grants.length, 1);
      const grant = parsed.grants[0]!;
      assert.equal(grant.scope_id, scopeId);
      assert.equal(grant.principal_kind, "session");
      assert.equal(grant.principal_id, "sess-granted");
      assert.equal(grant.can_read, true);
      assert.equal(grant.can_write, true);
      assert.equal(grant.can_forget, false);
      assert.equal(grant.id, granted.json.grant.id);

      const missing = await api(b, "GET", "/api/v1/memory/scopes/scope_nope/grants");
      assert.equal(missing.status, 404);
      assert.equal(errorCode(missing.json), ERROR_CODES.MEMORY_SCOPE_NOT_FOUND);

      // 无授权的 session actor 直接调 service → 403。
      expectHttpError(
        () => b.app.memory.listGrants({ kind: "session", id: "sess-nogrant" }, scopeId),
        ERROR_CODES.MEMORY_ACCESS_DENIED,
        403,
      );
    } finally {
      await b.app.close();
    }
  });
});
