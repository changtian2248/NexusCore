// CT3-BE-04：NexusMemory HTTP 端点 + 统一工具桥（/api/v1/memory/tools/:tool）测试。
// 真实 HTTP + 临时 dataDir；team worker / mission worker 关闭；记忆时钟可控。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ERROR_CODES,
  memoryIndexSchema,
  memoryScopeSchema,
  memoryTombstoneSchema,
  memorySearchResultSchema,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";

const TOKEN = "test-token";
const USER_SCOPE = "scope_user_default";
const roots: string[] = [];
const booted: AppHandle[] = [];

after(async () => {
  // 兜底：任何断言失败都不能遗留 HTTP 监听句柄，否则 node --test 不退出。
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
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct3-memory-api-"));
  roots.push(dir);
  const now = (): string => "2026-01-07T12:00:00.000Z";
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxm: { memory: { now } },
    },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");

  // 幂等关闭保护 + 登记，保证断言失败时也不会遗留监听句柄。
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
  body?: unknown,
  headersExtra: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${TOKEN}`,
    ...headersExtra,
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(`${b.base}${path}`, init);
  const json = (await response.json()) as Json;
  return { status: response.status, json };
}

/** 无 token 的裸请求（鉴权用例）。 */
async function rawApi(
  b: Booted,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(`${b.base}${path}`, init);
  const json = (await response.json()) as Json;
  return { status: response.status, json };
}

function errorCode(json: Json): string {
  return json.error.code as string;
}

function entryBody(scopeId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope_id: scopeId,
    type: "project",
    title: "架构约定",
    summary: "服务层统一走 MemoryService",
    body_md: "所有写路径只经 MemoryService，不直接写 SQLite。",
    tags: ["架构"],
    ...overrides,
  };
}

describe("CT3-BE-04 NexusMemory HTTP + 工具桥", () => {
  it("1. 鉴权：无 token 的作用域列表与工具桥都是 401", async () => {
    const b = await boot();
    const list = await rawApi(b, "GET", "/api/v1/memory/scopes");
    assert.equal(list.status, 401);
    const tool = await rawApi(b, "POST", "/api/v1/memory/tools/nexus_memory.search", {
      scope_id: USER_SCOPE,
    });
    assert.equal(tool.status, 401);
    await b.app.close();
  });

  it("2. 作用域：默认用户作用域 + 创建 project 作用域 + 非法 body 400", async () => {
    const b = await boot();
    const list = await api(b, "GET", "/api/v1/memory/scopes");
    assert.equal(list.status, 200);
    assert.ok(list.json.scopes.some((s: Json) => s.id === USER_SCOPE));

    const created = await api(b, "POST", "/api/v1/memory/scopes", {
      kind: "project",
      owner: "owner",
      name: "NexusCore 项目",
      access_policy: "granted",
    });
    assert.equal(created.status, 201);
    const scope = memoryScopeSchema.parse(created.json.scope);
    assert.equal(scope.kind, "project");

    const invalid = await api(b, "POST", "/api/v1/memory/scopes", {
      kind: "project",
      owner: "owner",
      name: "",
    });
    assert.equal(invalid.status, 400);

    const again = await api(b, "GET", "/api/v1/memory/scopes");
    assert.equal(again.json.scopes.length, 2);
    await b.app.close();
  });

  it("3. 授权 API：grants 201；不存在的作用域 404", async () => {
    const b = await boot();
    const granted = await api(b, "POST", `/api/v1/memory/scopes/${USER_SCOPE}/grants`, {
      principal_kind: "session",
      principal_id: "s1",
      can_read: true,
      can_write: false,
      can_forget: false,
    });
    assert.equal(granted.status, 201);
    assert.equal(granted.json.grant.principal_id, "s1");
    assert.equal(granted.json.grant.can_read, true);

    const missing = await api(b, "POST", "/api/v1/memory/scopes/scope_nope/grants", {
      principal_kind: "session",
      principal_id: "s1",
    });
    assert.equal(missing.status, 404);
    assert.equal(errorCode(missing.json), ERROR_CODES.MEMORY_SCOPE_NOT_FOUND);
    await b.app.close();
  });

  it("4. 条目 API：创建 / 读取 / 更新 / 版本冲突 / 幂等键", async () => {
    const b = await boot();
    const created = await api(
      b,
      "POST",
      `/api/v1/memory/scopes/${USER_SCOPE}/entries`,
      entryBody(USER_SCOPE, { idempotency_key: "k-entry-1" }),
    );
    assert.equal(created.status, 201);
    assert.equal(created.json.created, true);
    assert.equal(created.json.revision, 1);
    const entryId = created.json.entry.id as string;

    const mismatch = await api(
      b,
      "POST",
      `/api/v1/memory/scopes/${USER_SCOPE}/entries`,
      entryBody("scope_other"),
    );
    assert.equal(mismatch.status, 400);

    const read = await api(b, "GET", `/api/v1/memory/scopes/${USER_SCOPE}/entries/${entryId}`);
    assert.equal(read.status, 200);
    assert.equal(read.json.entry.id, entryId);
    assert.equal(read.json.revisions.length, 1);
    assert.equal(read.json.revisions[0].revision, 1);

    const patched = await api(
      b,
      "PATCH",
      `/api/v1/memory/scopes/${USER_SCOPE}/entries/${entryId}`,
      { expected_revision: 1, title: "架构约定（修订）" },
    );
    assert.equal(patched.status, 200);
    assert.equal(patched.json.revision, 2);
    assert.equal(patched.json.created, false);

    const conflict = await api(
      b,
      "PATCH",
      `/api/v1/memory/scopes/${USER_SCOPE}/entries/${entryId}`,
      { expected_revision: 1, title: "再改一次" },
    );
    assert.equal(conflict.status, 409);
    assert.equal(errorCode(conflict.json), ERROR_CODES.MEMORY_CONFLICT);

    const repeat = await api(
      b,
      "POST",
      `/api/v1/memory/scopes/${USER_SCOPE}/entries`,
      entryBody(USER_SCOPE, { idempotency_key: "k-entry-1" }),
    );
    assert.ok(repeat.status === 200 || repeat.status === 201);
    assert.equal(repeat.json.created, false);
    assert.equal(repeat.json.entry.id, entryId);
    await b.app.close();
  });

  it("5. 敏感内容：写入被拒绝且不落库", async () => {
    const b = await boot();
    const denied = await api(
      b,
      "POST",
      `/api/v1/memory/scopes/${USER_SCOPE}/entries`,
      entryBody(USER_SCOPE, { body_md: "密钥 sk-abcdefgh1234 请勿写入" }),
    );
    assert.equal(denied.status, 400);
    assert.equal(errorCode(denied.json), ERROR_CODES.MEMORY_SENSITIVE_CONTENT);
    const rows = b.app.memory.store.listMemoryEntries(USER_SCOPE);
    assert.equal(rows.length, 0);
    await b.app.close();
  });

  it("6. 索引 API：结构合法、含标题、max_tokens 校验", async () => {
    const b = await boot();
    await api(
      b,
      "POST",
      `/api/v1/memory/scopes/${USER_SCOPE}/entries`,
      entryBody(USER_SCOPE, { title: "索引里的标题" }),
    );
    const index = await api(b, "GET", `/api/v1/memory/scopes/${USER_SCOPE}/index`);
    assert.equal(index.status, 200);
    const parsed = memoryIndexSchema.parse(index.json);
    assert.equal(parsed.scope_id, USER_SCOPE);
    assert.ok(parsed.content.includes("索引里的标题"));

    const tooSmall = await api(b, "GET", `/api/v1/memory/scopes/${USER_SCOPE}/index?max_tokens=50`);
    assert.equal(tooSmall.status, 400);

    const small = await api(b, "GET", `/api/v1/memory/scopes/${USER_SCOPE}/index?max_tokens=200`);
    assert.equal(small.status, 200);
    assert.ok((small.json.token_estimate as number) <= 200);
    await b.app.close();
  });

  it("7. 工具桥（owner）：upsert / search / index / read / propose_rule", async () => {
    const b = await boot();
    const upsert = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.upsert", {
      ...entryBody(USER_SCOPE, { title: "工具桥写入的条目" }),
    });
    assert.equal(upsert.status, 200);
    assert.equal(upsert.json.created, true);
    assert.equal(upsert.json.revision, 1);
    const entryId = upsert.json.entry.id as string;

    const search = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.search", {
      scope_id: USER_SCOPE,
      query: "工具桥",
    });
    assert.equal(search.status, 200);
    const result = memorySearchResultSchema.parse(search.json);
    assert.equal(result.scope_id, USER_SCOPE);
    assert.ok(result.total >= 1);
    assert.ok(result.items.some((item) => item.id === entryId));

    const index = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.index", {
      scope_id: USER_SCOPE,
    });
    assert.equal(index.status, 200);
    memoryIndexSchema.parse(index.json);

    const read = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.read", {
      scope_id: USER_SCOPE,
      entry_id: entryId,
    });
    assert.equal(read.status, 200);
    assert.equal(read.json.entry.id, entryId);
    assert.ok(Array.isArray(read.json.revisions));

    const rule = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.propose_rule", {
      scope_id: USER_SCOPE,
      title: "写路径唯一",
      rationale: "避免绕过服务层",
      proposed_rule: "记忆写路径只经 MemoryService",
      source_entry_ids: [entryId],
    });
    assert.equal(rule.status, 200);
    assert.equal(rule.json.status, "pending_approval");
    await b.app.close();
  });

  it("8. 工具桥 session 身份：自己的作用域零手工授权可用，跨 scope 未授权 403 → 显式 read → write", async () => {
    const b = await boot();
    const session = await b.app.runtime.createSession({ harness: "mock", title: "会话甲" });
    // C7 后用户作用域是自动绑的，拿它验「未授权」已经不成立了；
    // 跨 scope 共享才是显式授权的地盘。
    const other = b.app.memory.createScope(
      { kind: "owner" },
      { kind: "project", owner: "owner", name: "别人项目", access_policy: "granted" },
    );
    // A8：身份来自轮次 capability（长效 nxs_ 不出服务端），自报头不算数。
    // capability 里不塞 scope 列表，所以下面「中途显式授权立刻生效」才成立。
    const issued = b.app.toolBridge.issueCredential(b.app.store.getSession(session.id)!, "test-turn");
    const headers = { authorization: `Bearer ${issued.capability}` };

    const own = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.search", { scope_id: USER_SCOPE, query: "" }, headers);
    assert.equal(own.status, 200, "普通会话零手工授权就该能搜自己的用户作用域");

    const denied = await api(
      b,
      "POST",
      "/api/v1/memory/tools/nexus_memory.search",
      { scope_id: other.id, query: "" },
      headers,
    );
    assert.equal(denied.status, 403);
    assert.equal(errorCode(denied.json), ERROR_CODES.MEMORY_ACCESS_DENIED);

    await api(b, "POST", `/api/v1/memory/scopes/${other.id}/grants`, {
      principal_kind: "session",
      principal_id: session.id,
      can_read: true,
      can_write: false,
    });
    const allowed = await api(
      b,
      "POST",
      "/api/v1/memory/tools/nexus_memory.search",
      { scope_id: other.id, query: "" },
      headers,
    );
    assert.equal(allowed.status, 200);

    const writeDenied = await api(
      b,
      "POST",
      "/api/v1/memory/tools/nexus_memory.upsert",
      entryBody(other.id, { title: "会话写入" }),
      headers,
    );
    assert.equal(writeDenied.status, 403);
    assert.equal(errorCode(writeDenied.json), ERROR_CODES.MEMORY_ACCESS_DENIED);

    await api(b, "POST", `/api/v1/memory/scopes/${other.id}/grants`, {
      principal_kind: "session",
      principal_id: session.id,
      can_read: true,
      can_write: true,
    });
    const writeOk = await api(
      b,
      "POST",
      "/api/v1/memory/tools/nexus_memory.upsert",
      entryBody(other.id, { title: "会话写入" }),
      headers,
    );
    assert.equal(writeOk.status, 200);
    assert.equal(writeOk.json.created, true);
    await b.app.close();
  });

  it("9. reviewer：HTTP 自报头不算身份（401），服务层 reviewer 一律拒绝并留审计", async () => {
    const b = await boot();
    // C1 之前 x-nexus-reviewer-id 就能自称审查员、什么头都不带更是 owner。
    const forged = await fetch(`${b.base}/api/v1/memory/tools/nexus_memory.index`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-nexus-reviewer-id": "r1" },
      body: JSON.stringify({ scope_id: USER_SCOPE }),
    });
    assert.equal(forged.status, 401);

    // 审查员凭据类型归契约 v2；服务层的零记忆隔离现在就得守住。
    for (const [tool, input] of [
      ["nexus_memory.index", { scope_id: USER_SCOPE }],
      ["nexus_memory.search", { scope_id: USER_SCOPE, query: "" }],
    ] as const) {
      assert.throws(
        () => b.app.memory.invokeTool({ kind: "reviewer", id: "r1" }, tool, input),
        (error: unknown) => (error as { code?: string }).code === ERROR_CODES.MEMORY_ACCESS_DENIED,
      );
    }
    const events = b.app.memory.store.listMemoryAccessEvents({ actorKind: "reviewer" });
    assert.ok(events.length >= 2);
    assert.ok(events.every((row) => row.result === "denied"));
    assert.ok(events.some((row) => row.detail === "reviewer_no_memory"));
    await b.app.close();
  });

  it("10. 错误码：未知工具 404 / 非法入参 400 / 作用域与条目 404", async () => {
    const b = await boot();
    const bogus = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.bogus", {});
    assert.equal(bogus.status, 404);
    assert.equal(errorCode(bogus.json), ERROR_CODES.MEMORY_TOOL_NOT_FOUND);

    const invalid = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.read", {
      scope_id: USER_SCOPE,
    });
    assert.equal(invalid.status, 400);
    assert.equal(errorCode(invalid.json), ERROR_CODES.MEMORY_TOOL_INVALID);

    const noScope = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.search", {
      scope_id: "scope_nope",
      query: "",
    });
    assert.equal(noScope.status, 404);
    assert.equal(errorCode(noScope.json), ERROR_CODES.MEMORY_SCOPE_NOT_FOUND);

    const noEntry = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.read", {
      scope_id: USER_SCOPE,
      entry_id: "entry_nope",
    });
    assert.equal(noEntry.status, 404);
    assert.equal(errorCode(noEntry.json), ERROR_CODES.MEMORY_ENTRY_NOT_FOUND);
    await b.app.close();
  });

  it("11. 遗忘 API + 防复活：delete 后 404 / 搜不到 / 同幂等键 409", async () => {
    const b = await boot();
    const created = await api(
      b,
      "POST",
      `/api/v1/memory/scopes/${USER_SCOPE}/entries`,
      entryBody(USER_SCOPE, { title: "待遗忘条目", idempotency_key: "k-forget-1" }),
    );
    const entryId = created.json.entry.id as string;

    const forgotten = await api(
      b,
      "POST",
      `/api/v1/memory/scopes/${USER_SCOPE}/entries/${entryId}/forget`,
      { reason: "删除", mode: "delete" },
    );
    assert.equal(forgotten.status, 200);
    assert.equal(forgotten.json.entry_id, entryId);
    assert.equal(forgotten.json.mode, "delete");
    memoryTombstoneSchema.parse(forgotten.json.tombstone);

    const read = await api(b, "GET", `/api/v1/memory/scopes/${USER_SCOPE}/entries/${entryId}`);
    assert.equal(read.status, 404);

    const search = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.search", {
      scope_id: USER_SCOPE,
      query: "待遗忘条目",
    });
    assert.equal(search.status, 200);
    assert.equal(search.json.total, 0);
    assert.equal(search.json.items.length, 0);

    const revive = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.upsert", {
      ...entryBody(USER_SCOPE, { title: "复活尝试", idempotency_key: "k-forget-1" }),
    });
    assert.equal(revive.status, 409);
    assert.equal(errorCode(revive.json), ERROR_CODES.MEMORY_CONFLICT);
    await b.app.close();
  });

  it("12. 视图文件：MEMORY.md / topics 生成与删除", async () => {
    const b = await boot();
    const created = await api(
      b,
      "POST",
      `/api/v1/memory/scopes/${USER_SCOPE}/entries`,
      entryBody(USER_SCOPE, { title: "视图标题甲" }),
    );
    const entryId = created.json.entry.id as string;
    const viewsDir = join(b.dir, "memory", "views", USER_SCOPE);
    const memoryMd = join(viewsDir, "MEMORY.md");
    const topicMd = join(viewsDir, "topics", `${entryId}.md`);
    assert.ok(existsSync(memoryMd));
    assert.ok(existsSync(topicMd));

    const index = await api(b, "GET", `/api/v1/memory/scopes/${USER_SCOPE}/index`);
    assert.equal(index.status, 200);
    assert.ok(readFileSync(memoryMd, "utf8").includes("视图标题甲"));

    await api(
      b,
      "POST",
      `/api/v1/memory/scopes/${USER_SCOPE}/entries/${entryId}/forget`,
      { reason: "清理", mode: "delete" },
    );
    assert.equal(existsSync(topicMd), false);
    await b.app.close();
  });
});
