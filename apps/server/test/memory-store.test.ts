import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  MemoryStore,
  type MemoryAccessEventRow,
  type MemoryEntryRow,
  type MemoryRulesProposalRow,
  type MemoryScopeGrantRow,
  type MemoryScopeRow,
  type MemoryRevisionRow,
  type MemoryTombstoneRow,
} from "../src/memory/store.js";

const root = mkdtempSync(join(tmpdir(), "nxm-store-"));
const store = new MemoryStore(root);

after(() => {
  try {
    store.close();
  } catch {
    // 忽略重复关闭
  }
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 上临时目录偶发被占用，不影响断言。
  }
});

const TABLES = [
  "memory_scopes",
  "memory_entries",
  "memory_revisions",
  "memory_scope_grants",
  "memory_access_events",
  "memory_tombstones",
  "memory_rules_proposals",
];

function scopeRow(id: string, over: Partial<MemoryScopeRow> = {}): MemoryScopeRow {
  return {
    id,
    kind: "user",
    owner: "owner",
    name: id,
    access_policy: "granted",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function entryRow(id: string, over: Partial<MemoryEntryRow> = {}): MemoryEntryRow {
  return {
    id,
    scope_id: "scope_a",
    type: "user",
    title: id,
    summary: "",
    body_md: "body",
    status: "active",
    revision: 1,
    tags_json: "[]",
    source_refs_json: "[]",
    confidence: null,
    verified_at: null,
    expires_at: null,
    experience_json: null,
    idempotency_key: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function revisionRow(id: string, entryId: string, revision: number): MemoryRevisionRow {
  return {
    id,
    entry_id: entryId,
    revision,
    change_reason: "create",
    changed_by: "owner",
    content_hash: `hash-${revision}`,
    created_at: "2026-01-01T00:00:00.000Z",
  };
}

function grantRow(id: string, over: Partial<MemoryScopeGrantRow> = {}): MemoryScopeGrantRow {
  return {
    id,
    scope_id: "scope_a",
    principal_kind: "session",
    principal_id: "sess_1",
    can_read: 1,
    can_write: 0,
    can_forget: 0,
    created_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function tombstoneRow(id: string, over: Partial<MemoryTombstoneRow> = {}): MemoryTombstoneRow {
  return {
    id,
    scope_id: "scope_a",
    entry_id: "e1",
    entry_revision: 1,
    reason: "用户要求遗忘",
    idempotency_key: null,
    created_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function eventRow(id: string, over: Partial<MemoryAccessEventRow> = {}): MemoryAccessEventRow {
  return {
    id,
    actor_kind: "owner",
    actor_id: "owner",
    action: "read",
    scope_id: "scope_a",
    entry_id: null,
    result: "allowed",
    detail: null,
    created_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function proposalRow(id: string, over: Partial<MemoryRulesProposalRow> = {}): MemoryRulesProposalRow {
  return {
    id,
    scope_id: "scope_a",
    title: id,
    rationale: "理由",
    proposed_rule: "规则",
    source_entry_ids_json: '["e1"]',
    status: "pending_approval",
    created_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

describe("MemoryStore 迁移与表", () => {
  it("默认文件位于 <dataDir>/memory/memory.sqlite3 且迁移 v1/v2/v3、7 张基础表齐全", () => {
    assert.equal(existsSync(join(root, "memory", "memory.sqlite3")), true);
    const versions = store.db
      .prepare("SELECT version FROM memory_migrations")
      .all()
      .map((row) => Number((row as { version: number }).version));
    assert.deepEqual(versions, [1, 2, 3, 4, 5, 6, 7]);
    const names = new Set(
      store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => (row as { name: string }).name),
    );
    for (const table of TABLES) assert.equal(names.has(table), true, `缺表 ${table}`);
  });

  it("重开同 dataDir 幂等且数据保留", () => {
    const dir = mkdtempSync(join(tmpdir(), "nxm-store-reopen-"));
    try {
      const first = new MemoryStore(dir);
      first.insertMemoryScope(scopeRow("scope_reopen"));
      first.insertMemoryEntry(entryRow("e_reopen", { scope_id: "scope_reopen", title: "保留" }));
      first.close();
      const second = new MemoryStore(dir);
      const versions = second.db
        .prepare("SELECT version FROM memory_migrations")
        .all()
        .map((row) => Number((row as { version: number }).version));
      assert.deepEqual(versions, [1, 2, 3, 4, 5, 6, 7]);
      assert.equal(second.getMemoryScope("scope_reopen")?.id, "scope_reopen");
      assert.equal(second.getMemoryEntry("e_reopen")?.title, "保留");
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MemoryStore scopes", () => {
  it("insert/get/list/kind 过滤/update 白名单", () => {
    store.insertMemoryScope(scopeRow("scope_a", { kind: "user", created_at: "2026-01-01T00:00:00.000Z" }));
    store.insertMemoryScope(scopeRow("scope_b", { kind: "project", created_at: "2026-01-02T00:00:00.000Z" }));
    assert.equal(store.getMemoryScope("scope_a")?.kind, "user");
    assert.equal(store.getMemoryScope("nope"), undefined);
    assert.deepEqual(
      store.listMemoryScopes().map((row) => row.id),
      ["scope_a", "scope_b"],
    );
    assert.deepEqual(
      store.listMemoryScopes({ kind: "project" }).map((row) => row.id),
      ["scope_b"],
    );
    store.updateMemoryScope("scope_a", { name: "改名", updated_at: "2026-02-01T00:00:00.000Z" });
    assert.equal(store.getMemoryScope("scope_a")?.name, "改名");
    assert.throws(() => store.updateMemoryScope("scope_a", { kind: "team" } as Partial<MemoryScopeRow>), /非法列：kind/);
  });
});

describe("MemoryStore grants", () => {
  it("upsert 首次插入、再次更新权限位；get/list", () => {
    store.upsertScopeGrant(grantRow("g1", { can_read: 1, can_write: 0, can_forget: 0 }));
    store.upsertScopeGrant(grantRow("g1_dup", { can_read: 1, can_write: 1, can_forget: 1 }));
    const grant = store.getScopeGrant("scope_a", "session", "sess_1");
    assert.equal(grant?.id, "g1");
    assert.equal(grant?.can_write, 1);
    assert.equal(grant?.can_forget, 1);
    store.upsertScopeGrant(grantRow("g2", { principal_kind: "agent", principal_id: "agent_1" }));
    assert.equal(store.listScopeGrants("scope_a").length, 2);
    assert.equal(store.getScopeGrant("scope_a", "agent", "nope"), undefined);
  });
});

describe("MemoryStore entries", () => {
  it("insert/get/list 过滤与排序、幂等键唯一", () => {
    store.insertMemoryEntry(
      entryRow("e1", { type: "user", status: "active", updated_at: "2026-01-01T00:00:00.000Z", idempotency_key: "k1" }),
    );
    store.insertMemoryEntry(
      entryRow("e2", { type: "project", status: "archived", updated_at: "2026-01-03T00:00:00.000Z" }),
    );
    store.insertMemoryEntry(
      entryRow("e3", { type: "user", status: "active", updated_at: "2026-01-02T00:00:00.000Z" }),
    );
    assert.equal(store.getMemoryEntry("e1")?.type, "user");
    assert.equal(store.getMemoryEntry("nope"), undefined);
    assert.deepEqual(
      store.listMemoryEntries("scope_a").map((row) => row.id),
      ["e2", "e3", "e1"],
    );
    assert.deepEqual(
      store.listMemoryEntries("scope_a", { type: "user" }).map((row) => row.id),
      ["e3", "e1"],
    );
    assert.deepEqual(
      store.listMemoryEntries("scope_a", { status: "archived" }).map((row) => row.id),
      ["e2"],
    );
    // 同 scope 重复幂等键抛错
    assert.throws(() => store.insertMemoryEntry(entryRow("e_dup", { idempotency_key: "k1" })));
    // 不同 scope 同 key 允许
    store.insertMemoryEntry(entryRow("e_other", { scope_id: "scope_b", idempotency_key: "k1" }));
    // null 幂等键多条允许
    store.insertMemoryEntry(entryRow("e_null_1"));
    store.insertMemoryEntry(entryRow("e_null_2"));
    assert.equal(store.findEntryByIdempotency("scope_a", "k1")?.id, "e1");
    assert.equal(store.findEntryByIdempotency("scope_a", "nope"), undefined);
  });
});

describe("MemoryStore search", () => {
  it("query/tag/type/status 过滤、total 与分页、排序、LIKE 转义", () => {
    store.insertMemoryScope(scopeRow("scope_s", { kind: "project" }));
    const base = { scope_id: "scope_s" };
    store.insertMemoryEntry(
      entryRow("s1", { ...base, title: "部署手册", summary: "摘要A", body_md: "正文无关键词", tags_json: '["ops"]', updated_at: "2026-01-01T00:00:00.000Z" }),
    );
    store.insertMemoryEntry(
      entryRow("s2", { ...base, type: "project", title: "无标题命中", summary: "包含部署字样", body_md: "x", tags_json: '["dev"]', updated_at: "2026-01-02T00:00:00.000Z" }),
    );
    store.insertMemoryEntry(
      entryRow("s3", { ...base, type: "reference", title: "正文命中", summary: "", body_md: "这里写了部署步骤", tags_json: '["ops","dev"]', updated_at: "2026-01-03T00:00:00.000Z" }),
    );
    store.insertMemoryEntry(
      entryRow("s4", { ...base, type: "reference", title: "已归档部署", summary: "", body_md: "y", status: "archived", tags_json: '["ops"]', updated_at: "2026-01-04T00:00:00.000Z" }),
    );
    store.insertMemoryEntry(
      entryRow("s5", { ...base, type: "reference", title: "100% 覆盖", summary: "", body_md: "百分号", tags_json: '["pct"]', updated_at: "2026-01-05T00:00:00.000Z" }),
    );
    store.insertMemoryEntry(
      entryRow("s6", { ...base, type: "reference", title: "snake_case 命名", summary: "", body_md: "下划线", tags_json: '["snake"]', updated_at: "2026-01-06T00:00:00.000Z" }),
    );

    const all = store.searchMemoryEntries("scope_s", { limit: 50 });
    assert.equal(all.total, 6);
    assert.deepEqual(
      all.rows.map((row) => row.id),
      ["s6", "s5", "s4", "s3", "s2", "s1"],
    );

    // query 命中 title / summary / body_md
    const byQuery = store.searchMemoryEntries("scope_s", { query: "部署", limit: 50 });
    assert.deepEqual(
      byQuery.rows.map((row) => row.id),
      ["s4", "s3", "s2", "s1"],
    );
    // status 过滤
    const active = store.searchMemoryEntries("scope_s", { query: "部署", status: "active", limit: 50 });
    assert.equal(active.total, 3);
    // type 过滤
    const byType = store.searchMemoryEntries("scope_s", { query: "部署", type: "reference", limit: 50 });
    assert.deepEqual(
      byType.rows.map((row) => row.id),
      ["s4", "s3"],
    );
    // tag 命中
    const byTag = store.searchMemoryEntries("scope_s", { tag: "ops", limit: 50 });
    assert.deepEqual(
      byTag.rows.map((row) => row.id),
      ["s4", "s3", "s1"],
    );
    // total 与 limit/offset
    const paged = store.searchMemoryEntries("scope_s", { query: "部署", limit: 2, offset: 1 });
    assert.equal(paged.total, 4);
    assert.deepEqual(
      paged.rows.map((row) => row.id),
      ["s3", "s2"],
    );
    // LIKE 特殊字符按字面量匹配
    const pct = store.searchMemoryEntries("scope_s", { query: "100%", limit: 50 });
    assert.deepEqual(
      pct.rows.map((row) => row.id),
      ["s5"],
    );
    const snake = store.searchMemoryEntries("scope_s", { query: "snake_case", limit: 50 });
    assert.deepEqual(
      snake.rows.map((row) => row.id),
      ["s6"],
    );
    assert.equal(store.searchMemoryEntries("scope_s", { query: "   ", limit: 10 }).total, 6);
  });
});

describe("MemoryStore update/delete", () => {
  it("update 白名单与生效；删除后 revisions 仍在", () => {
    store.insertMemoryEntry(entryRow("u1", { title: "旧标题", revision: 1 }));
    store.insertMemoryRevision(revisionRow("r_u1_1", "u1", 1));
    store.updateMemoryEntry("u1", { title: "新标题", revision: 2, status: "archived", updated_at: "2026-03-01T00:00:00.000Z" });
    const updated = store.getMemoryEntry("u1");
    assert.equal(updated?.title, "新标题");
    assert.equal(updated?.revision, 2);
    assert.equal(updated?.status, "archived");
    assert.throws(() => store.updateMemoryEntry("u1", { scope_id: "scope_b" } as Partial<MemoryEntryRow>), /非法列：scope_id/);

    store.deleteMemoryEntry("u1");
    assert.equal(store.getMemoryEntry("u1"), undefined);
    assert.equal(store.listMemoryRevisions("u1").length, 1);
  });
});

describe("MemoryStore revisions / tombstones / proposals", () => {
  it("revision 唯一与升序；tombstone 最新与倒序；规则提案 CRUD", () => {
    store.insertMemoryRevision(revisionRow("rv2", "e_rev", 2));
    store.insertMemoryRevision(revisionRow("rv1", "e_rev", 1));
    assert.throws(() => store.insertMemoryRevision(revisionRow("rv1_dup", "e_rev", 1)));
    assert.deepEqual(
      store.listMemoryRevisions("e_rev").map((row) => row.revision),
      [1, 2],
    );

    store.insertMemoryTombstone(tombstoneRow("t_old", { entry_id: "e_forget", created_at: "2026-01-01T00:00:00.000Z" }));
    store.insertMemoryTombstone(
      tombstoneRow("t_new", { entry_id: "e_forget", entry_revision: 3, idempotency_key: "idem_1", created_at: "2026-02-01T00:00:00.000Z" }),
    );
    assert.equal(store.findLatestTombstone("scope_a", "e_forget")?.id, "t_new");
    assert.equal(store.findLatestTombstone("scope_a", "nope"), undefined);
    assert.deepEqual(
      store.listMemoryTombstones("scope_a").map((row) => row.id),
      ["t_new", "t_old"],
    );
    assert.equal(store.findTombstoneByIdempotency("scope_a", "idem_1")?.id, "t_new");
    assert.equal(store.findTombstoneByIdempotency("scope_a", null), undefined);
    assert.equal(store.findTombstoneByIdempotency("scope_a", "nope"), undefined);

    store.insertMemoryRuleProposal(proposalRow("p1", { created_at: "2026-01-01T00:00:00.000Z" }));
    store.insertMemoryRuleProposal(proposalRow("p2", { created_at: "2026-02-01T00:00:00.000Z" }));
    assert.equal(store.getMemoryRuleProposal("p1")?.status, "pending_approval");
    assert.equal(store.getMemoryRuleProposal("nope"), undefined);
    assert.deepEqual(
      store.listMemoryRuleProposals("scope_a").map((row) => row.id),
      ["p2", "p1"],
    );
  });
});

describe("MemoryStore access events", () => {
  it("过滤、倒序与 limit", () => {
    store.insertMemoryAccessEvent(eventRow("ev1", { scope_id: "scope_a", actor_kind: "owner", actor_id: "owner", created_at: "2026-01-01T00:00:00.000Z" }));
    store.insertMemoryAccessEvent(eventRow("ev2", { scope_id: "scope_a", actor_kind: "session", actor_id: "sess_1", result: "denied", created_at: "2026-01-02T00:00:00.000Z" }));
    store.insertMemoryAccessEvent(eventRow("ev3", { scope_id: "scope_b", actor_kind: "session", actor_id: "sess_1", result: "not_found", created_at: "2026-01-03T00:00:00.000Z" }));

    assert.deepEqual(
      store.listMemoryAccessEvents().map((row) => row.id),
      ["ev3", "ev2", "ev1"],
    );
    assert.deepEqual(
      store.listMemoryAccessEvents({ scopeId: "scope_a" }).map((row) => row.id),
      ["ev2", "ev1"],
    );
    assert.deepEqual(
      store.listMemoryAccessEvents({ actorKind: "session", actorId: "sess_1" }).map((row) => row.id),
      ["ev3", "ev2"],
    );
    assert.deepEqual(
      store.listMemoryAccessEvents({ limit: 1 }).map((row) => row.id),
      ["ev3"],
    );
  });
});
