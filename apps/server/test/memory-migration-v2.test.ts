import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { ERROR_CODES } from "@nexuscore/contracts";
import { HttpError } from "../src/errors.js";
import { MemoryService, type MemoryActor } from "../src/memory/service.js";
import {
  MemoryStore,
  type MemoryDreamRunRow,
  type MemoryEntryRow,
  type MemoryJobRow,
} from "../src/memory/store.js";

const tempDirs: string[] = [];
const closables: { close(): void }[] = [];
const owner: MemoryActor = { kind: "owner" };

after(() => {
  for (const item of closables) {
    try {
      item.close();
    } catch {
      // 已关闭
    }
  }
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 上临时目录偶发被占用，不影响断言。
    }
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function openStore(prefix = "nxm-v2-store-", dir?: string): { dir: string; store: MemoryStore } {
  const dataDir = dir ?? tempDir(prefix);
  const store = new MemoryStore(dataDir);
  closables.push(store);
  return { dir: dataDir, store };
}

function openService(dataDir?: string): { dir: string; memory: MemoryService } {
  const dir = dataDir ?? tempDir("nxm-v2-service-");
  let clock = Date.parse("2026-01-01T00:00:00.000Z");
  let seq = 0;
  const memory = new MemoryService({
    dataDir: dir,
    now: () => {
      clock += 1000;
      return new Date(clock).toISOString();
    },
    newId: () => String((seq += 1)).padStart(8, "0"),
  });
  closables.push(memory);
  return { dir, memory };
}

function expectHttpError(fn: () => unknown, code: string, status?: number): HttpError {
  try {
    fn();
  } catch (error) {
    assert.equal(error instanceof HttpError, true, `期望 HttpError，实际 ${String(error)}`);
    const httpError = error as HttpError;
    assert.equal(httpError.code, code);
    if (status !== undefined) assert.equal(httpError.status, status);
    return httpError;
  }
  assert.fail(`期望抛出 ${code}`);
}

function entryRow(id: string, over: Partial<MemoryEntryRow> = {}): MemoryEntryRow {
  return {
    id,
    scope_id: "scope_v1",
    type: "project",
    title: id,
    summary: "",
    body_md: "正文",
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

function jobRow(id: string, over: Partial<MemoryJobRow> = {}): MemoryJobRow {
  return {
    id,
    kind: "extract",
    scope_id: "scope_user_default",
    mission_id: null,
    agent_id: null,
    cycle_id: null,
    status: "pending",
    idempotency_key: `idem-${id}`,
    payload_json: "{}",
    result_json: null,
    error_json: null,
    attempts: 0,
    max_attempts: 2,
    lease_owner: null,
    lease_expires_at: null,
    budget_entry_id: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    started_at: null,
    ended_at: null,
    ...over,
  };
}

function dreamRunRow(id: string, over: Partial<MemoryDreamRunRow> = {}): MemoryDreamRunRow {
  return {
    id,
    scope_id: "scope_s",
    job_id: "job-1",
    status: "pending",
    report_json: null,
    snapshot_json: null,
    created_at: "2026-01-01T00:00:00.000Z",
    started_at: null,
    ended_at: null,
    rolled_back_at: null,
    ...over,
  };
}

describe("MemoryStore 迁移 v2 与新表", () => {
  it("1. 全新库初始化 + 重开幂等", () => {
    const { dir, memory } = openService();
    memory.store.insertMemoryJob(jobRow("job_persist", { scope_id: "scope_persist" }));
    memory.store.insertMemoryDreamRun(
      dreamRunRow("run_persist", { scope_id: "scope_persist", job_id: "job_persist", status: "completed" }),
    );
    memory.store.setMemorySetting("automation", '{"dream_enabled":true}', "2026-01-01T00:00:00.000Z");
    memory.close();

    const reopened = new MemoryService({ dataDir: dir });
    closables.push(reopened);
    assert.equal(reopened.store.getMemoryJob("job_persist")?.scope_id, "scope_persist");
    assert.equal(reopened.store.getMemoryDreamRun("run_persist")?.job_id, "job_persist");
    assert.equal(reopened.store.getMemorySetting("automation"), '{"dream_enabled":true}');
    const versions = reopened.store.db
      .prepare("SELECT version FROM memory_migrations")
      .all()
      .map((row) => Number((row as { version: number }).version));
    assert.deepEqual(versions, [1, 2, 3, 4, 5, 6, 7]);

    // 再次关闭并打开仍幂等、数据仍在。
    reopened.close();
    const reopenedAgain = new MemoryService({ dataDir: dir });
    closables.push(reopenedAgain);
    assert.equal(reopenedAgain.store.getMemoryJob("job_persist")?.id, "job_persist");
    assert.equal(reopenedAgain.store.listMemoryJobs({ scopeId: "scope_persist" }).length, 1);
    assert.equal(reopenedAgain.store.listMemoryDreamRuns("scope_persist").length, 1);
    assert.equal(reopenedAgain.store.getMemorySetting("automation"), '{"dream_enabled":true}');
  });

  it("2. v1→v2/v3 升级：已有 v1 库只补执行 v2/v3 且保留旧数据", () => {
    const dir = tempDir("nxm-v2-upgrade-");
    const file = join(dir, "memory", "memory.sqlite3");
    mkdirSync(dirname(file), { recursive: true });
    const legacy = new DatabaseSync(file);
    legacy.exec(`
      CREATE TABLE memory_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO memory_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00.000Z');
      CREATE TABLE memory_scopes (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        access_policy TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE memory_entries (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        body_md TEXT NOT NULL,
        status TEXT NOT NULL,
        revision INTEGER NOT NULL,
        tags_json TEXT NOT NULL,
        source_refs_json TEXT NOT NULL,
        confidence REAL,
        verified_at TEXT,
        expires_at TEXT,
        idempotency_key TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO memory_scopes (id, kind, owner, name, access_policy, created_at, updated_at)
        VALUES ('scope_v1', 'project', 'owner', '旧作用域', 'shared', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO memory_entries (id, scope_id, type, title, summary, body_md, status, revision, tags_json, source_refs_json, confidence, verified_at, expires_at, idempotency_key, created_at, updated_at)
        VALUES ('e_v1', 'scope_v1', 'project', '旧条目', '旧摘要', '旧正文', 'active', 1, '[]', '[]', NULL, NULL, NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      CREATE TABLE memory_revisions (
        id TEXT PRIMARY KEY,
        entry_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        change_reason TEXT NOT NULL,
        changed_by TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    legacy.close();

    const { store } = openStore("nxm-v2-upgrade-store-", dir);
    const oldEntry = store.getMemoryEntry("e_v1");
    assert.equal(oldEntry?.title, "旧条目");
    assert.equal(oldEntry?.experience_json, null);
    assert.equal(store.getMemoryScope("scope_v1")?.name, "旧作用域");

    const columns = (
      store.db.prepare("PRAGMA table_info(memory_entries)").all() as unknown as { name: string }[]
    ).map((column) => column.name);
    assert.equal(columns.includes("experience_json"), true);

    store.insertMemoryEntry(
      entryRow("e_v2", { scope_id: "scope_v1", title: "新条目", experience_json: '{"event":"e"}' }),
    );
    assert.equal(store.getMemoryEntry("e_v2")?.experience_json, '{"event":"e"}');
    store.insertMemoryJob(jobRow("job_v2", { scope_id: "scope_v1" }));
    assert.equal(store.getMemoryJob("job_v2")?.id, "job_v2");

    const versions = store.db
      .prepare("SELECT version FROM memory_migrations ORDER BY version")
      .all()
      .map((row) => Number((row as { version: number }).version));
    assert.deepEqual(versions, [1, 2, 3, 4, 5, 6, 7]);
    const oldAppliedAt = store.db
      .prepare("SELECT applied_at FROM memory_migrations WHERE version = 1")
      .get() as unknown as { applied_at: string };
    assert.equal(oldAppliedAt.applied_at, "2026-01-01T00:00:00.000Z");
  });

  it("3. jobs 基本 CRUD/过滤/唯一", () => {
    const { store } = openStore();
    store.insertMemoryJob(
      jobRow("j1", {
        kind: "extract",
        status: "pending",
        scope_id: "scope_a",
        created_at: "2026-01-01T00:00:01.000Z",
      }),
    );
    store.insertMemoryJob(
      jobRow("j2", {
        kind: "dream",
        status: "completed",
        scope_id: "scope_b",
        created_at: "2026-01-01T00:00:02.000Z",
      }),
    );
    store.insertMemoryJob(
      jobRow("j3", {
        kind: "extract",
        status: "running",
        scope_id: "scope_a",
        created_at: "2026-01-01T00:00:03.000Z",
      }),
    );

    const j1 = store.getMemoryJob("j1");
    assert.equal(j1?.id, "j1");
    assert.equal(j1?.kind, "extract");
    assert.equal(j1?.status, "pending");
    assert.equal(j1?.payload_json, "{}");
    assert.equal(j1?.attempts, 0);
    assert.equal(j1?.max_attempts, 2);
    assert.equal(j1?.lease_owner, null);
    assert.equal(j1?.started_at, null);
    assert.equal(store.getMemoryJob("nope"), undefined);

    assert.deepEqual(
      store.listMemoryJobs({ status: "pending" }).map((row) => row.id),
      ["j1"],
    );
    assert.deepEqual(
      store.listMemoryJobs({ kind: "dream" }).map((row) => row.id),
      ["j2"],
    );
    assert.deepEqual(
      store.listMemoryJobs({ scopeId: "scope_a" }).map((row) => row.id),
      ["j3", "j1"],
    );
    assert.deepEqual(
      store.listMemoryJobs({ kind: "extract", status: "running" }).map((row) => row.id),
      ["j3"],
    );
    assert.deepEqual(
      store.listMemoryJobs().map((row) => row.id),
      ["j3", "j2", "j1"],
    );
    assert.deepEqual(
      store.listMemoryJobs({ limit: 1 }).map((row) => row.id),
      ["j3"],
    );
    assert.deepEqual(
      store.listMemoryJobs({ limit: 2 }).map((row) => row.id),
      ["j3", "j2"],
    );
    assert.equal(store.listMemoryJobs({ scopeId: "scope_missing" }).length, 0);
    assert.equal(store.findMemoryJobByIdempotencyKey("idem-j2")?.id, "j2");
    assert.equal(store.findMemoryJobByIdempotencyKey("nope"), undefined);

    // 重复 idempotency_key 触发 UNIQUE 约束。
    assert.throws(() => store.insertMemoryJob(jobRow("j_dup", { idempotency_key: "idem-j1" })), /UNIQUE/i);

    // update 只更新传入的键；空 patch 不报错也不改动。
    store.updateMemoryJob("j1", {
      status: "completed",
      result_json: '{"ok":true}',
      updated_at: "2026-01-02T00:00:00.000Z",
    });
    const updated = store.getMemoryJob("j1");
    assert.equal(updated?.status, "completed");
    assert.equal(updated?.result_json, '{"ok":true}');
    assert.equal(updated?.updated_at, "2026-01-02T00:00:00.000Z");
    assert.equal(updated?.attempts, 0);
    assert.equal(updated?.error_json, null);
    assert.equal(updated?.lease_owner, null);
    store.updateMemoryJob("j1", {});
    assert.deepEqual(store.getMemoryJob("j1"), updated);
    assert.throws(
      () =>
        store.updateMemoryJob(
          "j1",
          { kind: "dream" } as unknown as Parameters<MemoryStore["updateMemoryJob"]>[1],
        ),
      /非法列：kind/,
    );
  });

  it("4. claim 与租约：最旧优先、租约过期回收、超限 failed", () => {
    const { store } = openStore();
    const base = "2026-01-01T00:00:00.000Z";
    const t = (ms: number): string => new Date(Date.parse(base) + ms).toISOString();
    assert.equal(store.claimNextMemoryJob("owner-a", 1000, base), null);

    store.insertMemoryJob(jobRow("job-1", { created_at: t(0), updated_at: t(0) }));
    store.insertMemoryJob(jobRow("job-2", { created_at: t(500), updated_at: t(500) }));

    const first = store.claimNextMemoryJob("owner-a", 1000, base);
    assert.equal(first?.id, "job-1");
    assert.equal(first?.status, "running");
    assert.equal(first?.lease_owner, "owner-a");
    assert.equal(first?.lease_expires_at, t(1000));
    assert.equal(first?.started_at, base);
    assert.equal(first?.updated_at, base);
    assert.equal(first?.attempts, 0);

    const second = store.claimNextMemoryJob("owner-a", 1000, base);
    assert.equal(second?.id, "job-2");
    assert.equal(second?.status, "running");
    assert.equal(second?.lease_owner, "owner-a");
    assert.equal(second?.lease_expires_at, t(1000));
    assert.equal(second?.started_at, base);

    assert.equal(store.claimNextMemoryJob("owner-a", 1000, base), null);

    // 租约到期边界：running 且 lease_expires_at <= now 可被重新领取（最旧优先）。
    const expiredClaim = store.claimNextMemoryJob("owner-b", 1000, t(1000));
    assert.equal(expiredClaim?.id, "job-1");
    assert.equal(expiredClaim?.status, "running");
    assert.equal(expiredClaim?.lease_owner, "owner-b");
    assert.equal(expiredClaim?.lease_expires_at, t(2000));
    assert.equal(expiredClaim?.started_at, base);

    // 租约过期 → 均回 pending，清租约并记 lease_expired。
    const recovered = store.recoverStaleMemoryJobs(t(2000));
    assert.deepEqual(
      recovered.map((row) => row.id),
      ["job-1", "job-2"],
    );
    for (const row of recovered) {
      assert.equal(row.status, "pending");
      assert.equal(row.lease_owner, null);
      assert.equal(row.lease_expires_at, null);
      assert.equal(row.error_json, "lease_expired");
      assert.equal(row.updated_at, t(2000));
      assert.equal(row.ended_at, null);
      assert.equal(row.started_at, base);
    }
    // 已无过期 running 时再次回收为空。
    assert.deepEqual(store.recoverStaleMemoryJobs(t(2000)), []);

    // attempts 到上限后再领一次并过期 → failed + ended_at。
    store.updateMemoryJob("job-1", { attempts: 2, max_attempts: 2, updated_at: t(2500) });
    const reclaimed = store.claimNextMemoryJob("owner-b", 1000, t(3000));
    assert.equal(reclaimed?.id, "job-1");
    assert.equal(reclaimed?.status, "running");
    assert.equal(reclaimed?.lease_owner, "owner-b");
    assert.equal(reclaimed?.lease_expires_at, t(4000));
    assert.equal(reclaimed?.started_at, base);
    assert.equal(reclaimed?.updated_at, t(3000));

    const failed = store.recoverStaleMemoryJobs(t(4000));
    assert.deepEqual(
      failed.map((row) => row.id),
      ["job-1"],
    );
    assert.equal(failed[0]?.status, "failed");
    assert.equal(failed[0]?.ended_at, t(4000));
    assert.equal(failed[0]?.error_json, "lease_expired");
    assert.equal(failed[0]?.updated_at, t(4000));

    // job-2 未被误伤，仍可领取。
    const third = store.claimNextMemoryJob("owner-c", 1000, t(5000));
    assert.equal(third?.id, "job-2");
    assert.equal(third?.lease_owner, "owner-c");
  });

  it("5. findActiveDreamJob：仅 kind=dream 且 pending/running 的最近一条", () => {
    const { store } = openStore();
    store.insertMemoryJob(
      jobRow("d_done", {
        kind: "dream",
        scope_id: "scope_s",
        status: "completed",
        created_at: "2026-01-01T00:00:01.000Z",
      }),
    );
    store.insertMemoryJob(
      jobRow("d_pending", {
        kind: "dream",
        scope_id: "scope_s",
        status: "pending",
        created_at: "2026-01-01T00:00:02.000Z",
      }),
    );
    store.insertMemoryJob(
      jobRow("d_running", {
        kind: "dream",
        scope_id: "scope_s",
        status: "running",
        created_at: "2026-01-01T00:00:03.000Z",
      }),
    );
    store.insertMemoryJob(
      jobRow("d_cancelled", {
        kind: "dream",
        scope_id: "scope_s",
        status: "cancelled",
        created_at: "2026-01-01T00:00:04.000Z",
      }),
    );
    store.insertMemoryJob(
      jobRow("x_pending", {
        kind: "extract",
        scope_id: "scope_s",
        status: "pending",
        created_at: "2026-01-01T00:00:05.000Z",
      }),
    );
    store.insertMemoryJob(
      jobRow("d_other", {
        kind: "dream",
        scope_id: "scope_other",
        status: "pending",
        created_at: "2026-01-01T00:00:06.000Z",
      }),
    );

    assert.equal(store.findActiveDreamJob("scope_s")?.id, "d_running");
    assert.equal(store.findActiveDreamJob("scope_other")?.id, "d_other");
    assert.equal(store.findActiveDreamJob("scope_none"), undefined);

    store.updateMemoryJob("d_running", { status: "completed" });
    assert.equal(store.findActiveDreamJob("scope_s")?.id, "d_pending");
    store.updateMemoryJob("d_pending", { status: "cancelled" });
    assert.equal(store.findActiveDreamJob("scope_s"), undefined);
  });

  it("6. dream run CRUD：更新、按 job 查最新、列表排序与 limit", () => {
    const { store } = openStore();
    store.insertMemoryDreamRun(
      dreamRunRow("run-1", {
        scope_id: "scope_s",
        job_id: "job-a",
        created_at: "2026-01-01T00:00:01.000Z",
      }),
    );
    store.insertMemoryDreamRun(
      dreamRunRow("run-2", {
        scope_id: "scope_s",
        job_id: "job-b",
        created_at: "2026-01-01T00:00:02.000Z",
      }),
    );
    store.insertMemoryDreamRun(
      dreamRunRow("run-3", {
        scope_id: "scope_s",
        job_id: "job-a",
        created_at: "2026-01-01T00:00:03.000Z",
      }),
    );
    store.insertMemoryDreamRun(
      dreamRunRow("run-other", {
        scope_id: "scope_other",
        job_id: "job-c",
        created_at: "2026-01-01T00:00:04.000Z",
      }),
    );

    const created = store.getMemoryDreamRun("run-1");
    assert.equal(created?.status, "pending");
    assert.equal(created?.job_id, "job-a");
    assert.equal(created?.report_json, null);
    assert.equal(created?.snapshot_json, null);
    assert.equal(created?.rolled_back_at, null);
    assert.equal(store.getMemoryDreamRun("nope"), undefined);

    store.updateMemoryDreamRun("run-1", { status: "running", started_at: "2026-01-01T00:01:00.000Z" });
    assert.equal(store.getMemoryDreamRun("run-1")?.status, "running");
    assert.equal(store.getMemoryDreamRun("run-1")?.started_at, "2026-01-01T00:01:00.000Z");

    const report = JSON.stringify({
      summary: "整理完成",
      created_entry_ids: [],
      archived_entry_ids: [],
      conflicts: [],
      skipped: [],
      tokens: null,
      usage_source: null,
      rollback: null,
    });
    const snapshot = JSON.stringify({ changes: [] });
    store.updateMemoryDreamRun("run-1", {
      status: "completed",
      report_json: report,
      snapshot_json: snapshot,
      ended_at: "2026-01-01T00:02:00.000Z",
    });
    const done = store.getMemoryDreamRun("run-1");
    assert.equal(done?.status, "completed");
    assert.equal(done?.report_json, report);
    assert.equal(done?.snapshot_json, snapshot);
    assert.equal(done?.ended_at, "2026-01-01T00:02:00.000Z");
    assert.equal(done?.rolled_back_at, null);

    // 空 patch 不改动；非法列抛错。
    store.updateMemoryDreamRun("run-1", {});
    assert.deepEqual(store.getMemoryDreamRun("run-1"), done);
    assert.throws(
      () =>
        store.updateMemoryDreamRun(
          "run-1",
          { scope_id: "scope_x" } as unknown as Parameters<MemoryStore["updateMemoryDreamRun"]>[1],
        ),
      /非法列：scope_id/,
    );

    // 同一 job 多条运行记录取最新一条。
    assert.equal(store.findMemoryDreamRunByJobId("job-a")?.id, "run-3");
    assert.equal(store.findMemoryDreamRunByJobId("job-b")?.id, "run-2");
    assert.equal(store.findMemoryDreamRunByJobId("nope"), undefined);

    assert.deepEqual(
      store.listMemoryDreamRuns("scope_s").map((row) => row.id),
      ["run-3", "run-2", "run-1"],
    );
    assert.deepEqual(
      store.listMemoryDreamRuns("scope_s", 2).map((row) => row.id),
      ["run-3", "run-2"],
    );
    assert.deepEqual(
      store.listMemoryDreamRuns("scope_other").map((row) => row.id),
      ["run-other"],
    );
    assert.equal(store.listMemoryDreamRuns("scope_none").length, 0);
  });

  it("7. settings：不存在 null、写入、覆盖与重开保留", () => {
    const { dir, store } = openStore();
    assert.equal(store.getMemorySetting("automation"), null);
    assert.equal(store.getMemorySetting("missing"), null);

    store.setMemorySetting("automation", '{"dream_enabled":true}', "2026-01-01T00:00:00.000Z");
    assert.equal(store.getMemorySetting("automation"), '{"dream_enabled":true}');
    store.setMemorySetting("automation", '{"dream_enabled":false}', "2026-01-02T00:00:00.000Z");
    assert.equal(store.getMemorySetting("automation"), '{"dream_enabled":false}');
    store.setMemorySetting("other_key", "1", "2026-01-02T00:00:00.000Z");
    store.close();

    const reopened = openStore("nxm-v2-settings-", dir);
    assert.equal(reopened.store.getMemorySetting("automation"), '{"dream_enabled":false}');
    assert.equal(reopened.store.getMemorySetting("other_key"), "1");
    assert.equal(reopened.store.getMemorySetting("missing"), null);
    const row = reopened.store.db
      .prepare("SELECT updated_at FROM memory_settings WHERE key = ?")
      .get("automation") as unknown as { updated_at: string };
    assert.equal(row.updated_at, "2026-01-02T00:00:00.000Z");
  });
});

describe("MemoryService experience 与 ensureScopeById（CT4）", () => {
  it("8. experience 往返、更新/清空与敏感拒绝", () => {
    const { memory } = openService();
    const scopeId = "scope_user_default";
    const experience = { event: "e", reason: "r", validation_status: "observed" as const, confidence: 0.7 };
    const created = memory.upsertEntry(owner, {
      scope_id: scopeId,
      type: "feedback",
      title: "带经验的条目",
      summary: "摘要",
      body_md: "正文",
      tags: [],
      source_refs: [],
      experience,
    });
    assert.equal(created.created, true);
    assert.deepEqual(created.entry.experience, experience);
    assert.equal("experience" in created.entry, true);
    assert.equal(memory.store.getMemoryEntry(created.entry.id)?.experience_json, JSON.stringify(experience));

    const read = memory.readEntry(owner, scopeId, created.entry.id);
    assert.deepEqual(read.entry.experience, experience);
    const searched = memory.search(owner, scopeId, { query: "带经验", limit: 10 });
    assert.equal(searched.items.length, 1);
    assert.deepEqual(searched.items[0]?.experience, experience);

    // 不带 experience → 输出始终含 experience: null。
    const plain = memory.upsertEntry(owner, {
      scope_id: scopeId,
      type: "user",
      title: "普通条目",
      summary: "",
      body_md: "正文",
      tags: [],
      source_refs: [],
    });
    assert.equal(plain.entry.experience, null);
    assert.equal("experience" in plain.entry, true);
    assert.equal(memory.store.getMemoryEntry(plain.entry.id)?.experience_json, null);
    const plainRead = memory.readEntry(owner, scopeId, plain.entry.id);
    assert.equal(plainRead.entry.experience, null);
    assert.equal("experience" in plainRead.entry, true);

    // 只改 experience：revision+1 且其它字段不变。
    const nextExperience = { event: "e2", rule: "r2", validation_status: "verified" as const, confidence: 1 };
    const updated = memory.updateEntry(owner, scopeId, created.entry.id, {
      expected_revision: 1,
      experience: nextExperience,
    });
    assert.equal(updated.revision, 2);
    assert.deepEqual(updated.entry.experience, nextExperience);
    assert.equal(updated.entry.title, "带经验的条目");
    assert.equal(memory.store.getMemoryEntry(created.entry.id)?.experience_json, JSON.stringify(nextExperience));

    // experience: null 清空。
    const cleared = memory.updateEntry(owner, scopeId, created.entry.id, {
      expected_revision: 2,
      experience: null,
    });
    assert.equal(cleared.revision, 3);
    assert.equal(cleared.entry.experience, null);
    assert.equal("experience" in cleared.entry, true);
    assert.equal(memory.store.getMemoryEntry(created.entry.id)?.experience_json, null);

    // 敏感内容藏在 experience 中同样拒绝且不落库。
    const beforeCount = memory.store.listMemoryEntries(scopeId).length;
    expectHttpError(
      () =>
        memory.upsertEntry(owner, {
          scope_id: scopeId,
          type: "feedback",
          title: "敏感经验",
          summary: "",
          body_md: "正文",
          tags: [],
          source_refs: [],
          experience: { reason: "sk-abcdefgh1234" },
        }),
      ERROR_CODES.MEMORY_SENSITIVE_CONTENT,
    );
    assert.equal(memory.store.listMemoryEntries(scopeId).length, beforeCount);
    assert.equal(
      memory.store.listMemoryEntries(scopeId).some((row) => row.title === "敏感经验"),
      false,
    );

    // 更新时把敏感内容写进 experience 也被拒绝且原条目不变。
    expectHttpError(
      () =>
        memory.updateEntry(owner, scopeId, created.entry.id, {
          expected_revision: 3,
          experience: { rule: "Bearer abc.def" },
        }),
      ERROR_CODES.MEMORY_SENSITIVE_CONTENT,
    );
    const afterDenied = memory.store.getMemoryEntry(created.entry.id);
    assert.equal(Number(afterDenied?.revision), 3);
    assert.equal(afterDenied?.experience_json, null);
    assert.equal(
      memory.store
        .listMemoryAccessEvents({ scopeId, limit: 500 })
        .some((row) => row.result === "denied" && row.detail === "sensitive_content"),
      true,
    );
  });

  it("9. ensureScopeById：创建、幂等不覆盖、授权后可读写、非法 id 拒绝", () => {
    const { memory } = openService();
    const created = memory.ensureScopeById("scope_mission_test1", {
      kind: "mission",
      owner: "owner",
      name: "使命：测试",
    });
    assert.equal(created.id, "scope_mission_test1");
    assert.equal(created.kind, "mission");
    assert.equal(created.owner, "owner");
    assert.equal(created.name, "使命：测试");
    assert.equal(created.access_policy, "granted");
    assert.equal(created.created_at, created.updated_at);

    // 已存在：直接返回原作用域，不覆盖 name/access_policy。
    const again = memory.ensureScopeById("scope_mission_test1", {
      kind: "mission",
      owner: "owner",
      name: "新名字",
      access_policy: "owner_only",
    });
    assert.deepEqual(again, created);
    assert.equal(memory.store.getMemoryScope("scope_mission_test1")?.name, "使命：测试");
    assert.equal(memory.store.getMemoryScope("scope_mission_test1")?.access_policy, "granted");
    assert.equal(memory.store.listMemoryScopes().filter((row) => row.id === "scope_mission_test1").length, 1);

    // 授权后 agent 可读/可写。
    const grant = memory.grantScope(owner, "scope_mission_test1", {
      principal_kind: "agent",
      principal_id: "a1",
      can_read: true,
      can_write: true,
      can_forget: false,
    });
    assert.equal(grant.principal_id, "a1");
    assert.equal(grant.can_read, true);
    assert.equal(grant.can_write, true);
    assert.equal(grant.can_forget, false);

    const agentActor: MemoryActor = { kind: "agent", id: "a1" };
    const written = memory.upsertEntry(agentActor, {
      scope_id: "scope_mission_test1",
      type: "project",
      title: "成员写入",
      summary: "摘要",
      body_md: "正文",
      tags: [],
      source_refs: [],
    });
    assert.equal(written.created, true);
    const read = memory.readEntry(agentActor, "scope_mission_test1", written.entry.id);
    assert.equal(read.entry.title, "成员写入");
    assert.equal(memory.search(agentActor, "scope_mission_test1", { query: "成员", limit: 10 }).total, 1);

    // 非法 id：含空格/大写/超长/空串 → 400 VALIDATION_INVALID_REQUEST。
    for (const badId of ["scope mission", "Scope_mission", "a".repeat(121), ""]) {
      const error = expectHttpError(
        () => memory.ensureScopeById(badId, { kind: "mission", owner: "owner", name: "非法" }),
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        400,
      );
      assert.equal(error.status, 400);
      assert.equal(memory.store.getMemoryScope(badId), undefined);
    }

    // 合法字符集（含冒号/连字符/数字）可创建。
    const colonScope = memory.ensureScopeById("scope:agent-x_1", {
      kind: "agent",
      owner: "owner",
      name: "成员：a1",
    });
    assert.equal(colonScope.id, "scope:agent-x_1");
    assert.equal(colonScope.access_policy, "granted");
  });
});
