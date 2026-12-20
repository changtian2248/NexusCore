// CT4-BE-04：NM3 AutoDream 周期整理（手跑/阈值调度/去重/CAS/归档与回滚/预算/暂停/恢复/列表 API）。
// 真实 HTTP + 临时 dataDir + mock 适配器 + 注入 MemoryModelRunner（不触发真实 harness）。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ERROR_CODES,
  memoryDreamRunListResponseSchema,
  memoryDreamRunResponseSchema,
  memorySettingsResponseSchema,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import type { MemoryModelRequest, MemoryModelResult, MemoryModelRunner } from "../src/memory/model-runner.js";

const TOKEN = "test-token";
const SCOPE = "scope_user_default";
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

interface Clock {
  value: string;
}

function makeClock(start = "2026-03-01T00:00:00.000Z"): {
  clock: Clock;
  now: () => string;
  advance: (ms: number) => void;
} {
  const clock: Clock = { value: start };
  return {
    clock,
    now: () => clock.value,
    advance: (ms: number) => {
      clock.value = new Date(Date.parse(clock.value) + ms).toISOString();
    },
  };
}

async function boot(options: { runner?: MemoryModelRunner; now?: () => string } = {}): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct4-dream-"));
  roots.push(dir);
  const now = options.now ?? (() => "2026-03-01T00:00:00.000Z");
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxm: { memory: { now } },
      nxmAutomation: {
        // A1 后没有默认执行器，测试演练要显式指定 mock。
        defaultHarness: "mock",
        startWorker: false,
        now,
        leaseMs: 1000,
        ...(options.runner !== undefined ? { runner: options.runner } : {}),
      },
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
  options: { body?: unknown; token?: string | null } = {},
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = {};
  if (options.token !== null) headers["authorization"] = `Bearer ${options.token ?? TOKEN}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const response = await fetch(`${b.base}${path}`, init);
  return { status: response.status, json: (await response.json()) as Json };
}

function makeRunner(
  handler: () => Promise<MemoryModelResult> | MemoryModelResult,
): { runner: MemoryModelRunner; calls: MemoryModelRequest[] } {
  const calls: MemoryModelRequest[] = [];
  return {
    calls,
    runner: {
      async run(req: MemoryModelRequest): Promise<MemoryModelResult> {
        calls.push(req);
        return await handler();
      },
    },
  };
}

function addEntry(
  b: Booted,
  scopeId: string,
  title: string,
  body: string,
): { id: string; title: string; body: string } {
  const result = b.app.memory.upsertEntry(
    { kind: "owner" },
    {
      scope_id: scopeId,
      type: "user",
      title,
      summary: `${title} 摘要`,
      body_md: body,
      tags: ["偏好"],
      source_refs: ["test:seed"],
    },
  );
  return { id: result.entry.id, title, body };
}

async function requestDream(b: Booted, scopeId: string, body: unknown = {}): Promise<Json> {
  const res = await api(b, "POST", `/api/v1/memory/scopes/${scopeId}/dreams`, { body });
  assert.equal(res.status, 202);
  return memoryDreamRunResponseSchema.parse(res.json).dream_run;
}

async function getDream(b: Booted, dreamId: string): Promise<Json> {
  const res = await api(b, "GET", `/api/v1/memory/dreams/${dreamId}`);
  assert.equal(res.status, 200);
  return memoryDreamRunResponseSchema.parse(res.json).dream_run;
}

async function patchSettings(b: Booted, body: Record<string, unknown>): Promise<void> {
  const res = await api(b, "PATCH", "/api/v1/memory/automation/settings", { body });
  assert.equal(res.status, 200);
  memorySettingsResponseSchema.parse(res.json);
}

function dreamPlan(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    summary: "模拟整理完成",
    merged: [],
    archived: [],
    conflicts: [],
    ...overrides,
  });
}

function contract(title: string): Record<string, unknown> {
  return {
    title,
    purpose: "验证 CT4 AutoDream",
    objective: "手跑/阈值/CAS/回滚/预算/暂停",
    deadline: null,
    review_interval: null,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "strict_supervision",
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
  };
}

async function createMission(b: Booted, title: string): Promise<string> {
  const res = await api(b, "POST", "/api/v1/missions", { body: contract(title) });
  assert.equal(res.status, 201);
  return res.json.mission.id as string;
}

async function startMission(b: Booted, missionId: string): Promise<void> {
  const res = await api(b, "POST", `/api/v1/missions/${missionId}/start`, { body: {} });
  assert.equal(res.status, 200);
}

async function patchBudget(b: Booted, missionId: string, hardLimit: number | null): Promise<void> {
  const res = await api(b, "PATCH", `/api/v1/missions/${missionId}/budget`, {
    body: { hard_limit_tokens: hardLimit },
  });
  assert.equal(res.status, 200);
}

describe("CT4-BE-04 NM3 AutoDream 周期整理", () => {
  it("1. 手跑 dream（user scope）：合并 2 条为 1 条、报告/归档/预算用量正确、列表含该 run、再次 tick 不重复", async () => {
    const calls: MemoryModelRequest[] = [];
    let planText = "";
    const runner: MemoryModelRunner = {
      async run(req: MemoryModelRequest): Promise<MemoryModelResult> {
        calls.push(req);
        return { text: planText, usageTokens: 321, usageSource: "provider", harnessSessionId: null };
      },
    };
    const b = await boot({ runner });
    try {
      const a = addEntry(b, SCOPE, "偏好 A", "喜欢深色主题与紧凑布局");
      const c = addEntry(b, SCOPE, "偏好 B", "喜欢深色主题，回复使用中文");
      planText = dreamPlan({
        summary: "合并重复偏好",
        merged: [
          {
            source_entry_ids: [a.id, c.id],
            type: "user",
            title: "合并偏好",
            summary: "合并后的偏好摘要",
            body_md: "合并后的偏好正文",
            tags: ["合并"],
          },
        ],
      });

      const run = await requestDream(b, SCOPE);
      assert.equal(run.status, "pending");
      assert.equal(run.scope_id, SCOPE);
      assert.equal(run.report, null);
      assert.equal(run.rolled_back_at, null);
      assert.equal((await getDream(b, run.id)).status, "pending");

      await b.app.memoryAutomation.tick();
      assert.equal(calls.length, 1);
      const calledReq = calls[0]!;
      assert.equal(calledReq.kind, "dream");
      assert.equal(calledReq.scopeId, SCOPE);
      assert.equal(calledReq.missionId, null);
      assert.equal(calledReq.harnessId, "mock");
      assert.ok(calledReq.userPrompt.includes("NEXUSCORE_MEMORY_DREAM_V1"));
      assert.ok(calledReq.userPrompt.includes(`scope: ${SCOPE}`));
      assert.ok(calledReq.userPrompt.includes(`[${a.id}]`));
      assert.ok(calledReq.userPrompt.includes(`[${c.id}]`));
      assert.ok(calledReq.systemPrompt.includes("AutoDream 记忆整理器"));

      const finished = await getDream(b, run.id);
      assert.equal(finished.status, "completed");
      assert.ok(finished.started_at !== null);
      assert.ok(finished.ended_at !== null);
      assert.equal(finished.report.summary, "合并重复偏好");
      assert.equal(finished.report.created_entry_ids.length, 1);
      assert.equal(finished.report.archived_entry_ids.length, 2);
      assert.deepEqual(
        [...finished.report.archived_entry_ids].sort(),
        [a.id, c.id].sort(),
      );
      assert.deepEqual(finished.report.conflicts, []);
      assert.deepEqual(finished.report.skipped, []);
      assert.equal(finished.report.tokens, 321);
      assert.equal(finished.report.usage_source, "provider");
      assert.equal(finished.report.rollback, null);

      const mergedId = finished.report.created_entry_ids[0] as string;
      const mergedRow = b.app.memory.store.getMemoryEntry(mergedId);
      assert.equal(mergedRow?.status, "active");
      assert.equal(mergedRow?.title, "合并偏好");
      assert.equal(mergedRow?.body_md, "合并后的偏好正文");
      assert.equal(b.app.memory.store.getMemoryEntry(a.id)?.status, "archived");
      assert.equal(b.app.memory.store.getMemoryEntry(c.id)?.status, "archived");

      const list = await api(b, "GET", `/api/v1/memory/scopes/${SCOPE}/dreams`);
      assert.equal(list.status, 200);
      const runs = memoryDreamRunListResponseSchema.parse(list.json).dream_runs;
      assert.ok(runs.some((item) => item.id === run.id && item.status === "completed"));

      // 再次 tick 不重复执行。
      await b.app.memoryAutomation.tick();
      assert.equal(calls.length, 1);
    } finally {
      await b.app.close();
    }
  });

  it("2. 阈值调度：min_interval 0 / min_sessions 2，两个不同 session 访问后 tick 自动入队并完成 dream", async () => {
    const clock = makeClock();
    const suite = makeRunner(() => ({
      text: dreamPlan({ summary: "周期整理完成" }),
      usageTokens: 50,
      usageSource: "provider",
      harnessSessionId: null,
    }));
    const b = await boot({ runner: suite.runner, now: clock.now });
    try {
      await patchSettings(b, { dream_min_interval_hours: 0, dream_min_sessions: 2 });
      clock.advance(60 * 60 * 1000);
      // scope_user_default 为 shared 策略：显式授予 session 读权限后再 index（记录 session 访问审计）。
      for (const sessionId of ["sess-threshold-1", "sess-threshold-2"]) {
        b.app.memory.grantScope({ kind: "owner" }, SCOPE, {
          principal_kind: "session",
          principal_id: sessionId,
          can_read: true,
          can_write: true,
          can_forget: false,
        });
        b.app.memory.index({ kind: "session", id: sessionId }, SCOPE);
      }
      clock.advance(60 * 60 * 1000);
      await b.app.memoryAutomation.tick();

      assert.equal(suite.calls.length, 1);
      assert.equal(suite.calls[0]?.kind, "dream");
      const jobs = b.app.memoryAutomation.listJobs({ kind: "dream" });
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0]?.status, "completed");
      assert.equal(jobs[0]?.mission_id, null);
      assert.equal(jobs[0]?.scope_id, SCOPE);
      const runs = memoryDreamRunListResponseSchema.parse(
        (await api(b, "GET", `/api/v1/memory/scopes/${SCOPE}/dreams`)).json,
      ).dream_runs;
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.status, "completed");
      assert.equal(runs[0]?.report?.summary, "周期整理完成");
      assert.equal(
        b.app.memory.store.findActiveDreamJob(SCOPE),
        undefined,
      );
    } finally {
      await b.app.close();
    }
  });

  it("3. 阈值调度负例：仅 1 个 session / dream_enabled=false / dream_paused_scopes 均不入队；恢复后入队", async () => {
    const clock = makeClock();
    const suite = makeRunner(() => ({
      text: dreamPlan({ summary: "恢复后整理" }),
      usageTokens: 20,
      usageSource: "provider",
      harnessSessionId: null,
    }));
    const b = await boot({ runner: suite.runner, now: clock.now });
    try {
      await patchSettings(b, { dream_min_interval_hours: 0, dream_min_sessions: 2 });
      clock.advance(60 * 60 * 1000);
      b.app.memory.grantScope({ kind: "owner" }, SCOPE, {
        principal_kind: "session",
        principal_id: "sess-only-1",
        can_read: true,
        can_write: true,
        can_forget: false,
      });
      b.app.memory.index({ kind: "session", id: "sess-only-1" }, SCOPE);
      clock.advance(60 * 1000);
      await b.app.memoryAutomation.tick();
      assert.equal(suite.calls.length, 0);
      assert.equal(b.app.memoryAutomation.listJobs({ kind: "dream" }).length, 0);

      // 第二个 session 访问，但 dream_enabled=false。
      b.app.memory.grantScope({ kind: "owner" }, SCOPE, {
        principal_kind: "session",
        principal_id: "sess-only-2",
        can_read: true,
        can_write: true,
        can_forget: false,
      });
      b.app.memory.index({ kind: "session", id: "sess-only-2" }, SCOPE);
      await patchSettings(b, { dream_enabled: false });
      clock.advance(60 * 1000);
      await b.app.memoryAutomation.tick();
      assert.equal(suite.calls.length, 0);
      assert.equal(b.app.memoryAutomation.listJobs({ kind: "dream" }).length, 0);

      // 开启但 scope 被暂停。
      await patchSettings(b, { dream_enabled: true, dream_paused_scopes: [SCOPE] });
      clock.advance(60 * 1000);
      await b.app.memoryAutomation.tick();
      assert.equal(suite.calls.length, 0);
      assert.equal(b.app.memoryAutomation.listJobs({ kind: "dream" }).length, 0);

      // 取消暂停 → 阈值满足，入队并完成。
      await patchSettings(b, { dream_paused_scopes: [] });
      await b.app.memoryAutomation.tick();
      assert.equal(suite.calls.length, 1);
      const jobs = b.app.memoryAutomation.listJobs({ kind: "dream" });
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0]?.status, "completed");
      assert.ok(
        String(JSON.parse(b.app.memory.store.getMemoryJob(jobs[0]!.id)?.payload_json ?? "{}").trigger) ===
          "threshold",
      );
    } finally {
      await b.app.close();
    }
  });

  it("4. 手跑与 active 去重：连续两次 POST dreams 返回同一 run，jobs 中仅 1 条 active dream", async () => {
    const suite = makeRunner(() => ({
      text: dreamPlan(),
      usageTokens: 1,
      usageSource: "provider",
      harnessSessionId: null,
    }));
    const b = await boot({ runner: suite.runner });
    try {
      const first = await requestDream(b, SCOPE, { reason: "第一次" });
      const second = await requestDream(b, SCOPE, { reason: "第二次" });
      assert.equal(second.id, first.id);
      assert.equal(second.status, "pending");
      const activeJobs = b.app.memory.store.listMemoryJobs({ kind: "dream", status: "pending" });
      assert.equal(activeJobs.length, 1);
      assert.equal(activeJobs[0]?.id, first.job_id);
      assert.equal(b.app.memoryAutomation.listJobs({ kind: "dream" }).length, 1);
      assert.equal(suite.calls.length, 0);
    } finally {
      await b.app.close();
    }
  });

  it("5. CAS 冲突不覆盖：执行中更新 B 后合并计划整体跳过，记录 revision_changed_or_missing", async () => {
    let bRef: Booted | null = null;
    let targetB: { id: string } | null = null;
    let planText = "";
    const runner: MemoryModelRunner = {
      async run(): Promise<MemoryModelResult> {
        assert.ok(bRef !== null && targetB !== null);
        // 模拟执行期间用户更新 B（revision+1）。
        bRef.app.memory.updateEntry({ kind: "owner" }, SCOPE, targetB.id, {
          expected_revision: 1,
          title: "B 新标题",
          body_md: "B 新正文",
          change_reason: "并发更新",
        });
        return { text: planText, usageTokens: 60, usageSource: "provider", harnessSessionId: null };
      },
    };
    const b = await boot({ runner });
    bRef = b;
    try {
      const a = addEntry(b, SCOPE, "条目 A", "A 正文");
      const bb = addEntry(b, SCOPE, "条目 B", "B 正文");
      targetB = { id: bb.id };
      planText = dreamPlan({
        summary: "尝试合并 A 与 B",
        merged: [
          {
            source_entry_ids: [a.id, bb.id],
            type: "user",
            title: "合并 A+B",
            summary: "不应创建",
            body_md: "不应创建",
            tags: [],
          },
        ],
      });
      const run = await requestDream(b, SCOPE);
      await b.app.memoryAutomation.tick();
      const finished = await getDream(b, run.id);
      assert.equal(finished.status, "completed");
      assert.deepEqual(finished.report.created_entry_ids, []);
      assert.deepEqual(finished.report.archived_entry_ids, []);
      assert.equal(finished.report.conflicts.length, 1);
      assert.deepEqual(finished.report.conflicts[0].entry_ids, [a.id, bb.id]);
      assert.equal(finished.report.conflicts[0].note, "revision_changed_or_missing");

      const rowA = b.app.memory.store.getMemoryEntry(a.id);
      const rowB = b.app.memory.store.getMemoryEntry(bb.id);
      assert.equal(rowA?.status, "active");
      assert.equal(rowA?.revision, 1);
      assert.equal(rowB?.status, "active");
      assert.equal(rowB?.revision, 2);
      assert.equal(rowB?.title, "B 新标题");
      const active = b.app.memory.store.listMemoryEntries(SCOPE, { status: "active" });
      assert.equal(active.length, 2);
      assert.ok(active.every((row) => row.title !== "合并 A+B"));
    } finally {
      await b.app.close();
    }
  });

  it("6. archive 与回滚：归档 B 后回滚恢复 active/revision 3/内容一致、修订含 dream rollback、视图存在、二次回滚 409", async () => {
    let planText = "";
    const runner: MemoryModelRunner = {
      async run(): Promise<MemoryModelResult> {
        return { text: planText, usageTokens: 100, usageSource: "provider", harnessSessionId: null };
      },
    };
    const b = await boot({ runner });
    try {
      const a = addEntry(b, SCOPE, "保留条目 A", "A 正文");
      const bb = addEntry(b, SCOPE, "过时条目 B", "B 原始正文");
      planText = dreamPlan({
        summary: "归档过时条目",
        archived: [{ entry_id: bb.id, reason: "内容过时" }],
      });
      const run = await requestDream(b, SCOPE);
      await b.app.memoryAutomation.tick();
      let finished = await getDream(b, run.id);
      assert.equal(finished.status, "completed");
      assert.deepEqual(finished.report.archived_entry_ids, [bb.id]);
      assert.deepEqual(finished.report.created_entry_ids, []);
      const archivedRow = b.app.memory.store.getMemoryEntry(bb.id);
      assert.equal(archivedRow?.status, "archived");
      assert.equal(archivedRow?.revision, 2);

      const res = await api(b, "POST", `/api/v1/memory/dreams/${run.id}/rollback`);
      assert.equal(res.status, 200);
      finished = memoryDreamRunResponseSchema.parse(res.json).dream_run;
      assert.ok(finished.rolled_back_at !== null);
      assert.ok(finished.report.rollback !== null);
      assert.ok(typeof finished.report.rollback.at === "string" && finished.report.rollback.at.length > 0);
      assert.deepEqual(finished.report.rollback.restored, [bb.id]);
      assert.deepEqual(finished.report.rollback.archived, []);
      assert.deepEqual(finished.report.rollback.skipped, []);

      const restoredRow = b.app.memory.store.getMemoryEntry(bb.id);
      assert.equal(restoredRow?.status, "active");
      assert.equal(restoredRow?.revision, 3);
      assert.equal(restoredRow?.title, "过时条目 B");
      assert.equal(restoredRow?.body_md, "B 原始正文");
      assert.equal(restoredRow?.summary, "过时条目 B 摘要");
      assert.equal(restoredRow?.tags_json, JSON.stringify(["偏好"]));
      assert.equal(restoredRow?.source_refs_json, JSON.stringify(["test:seed"]));
      const revisions = b.app.memory.store.listMemoryRevisions(bb.id);
      assert.ok(revisions.some((row) => row.change_reason === "dream rollback" && row.revision === 3));
      assert.ok(
        existsSync(join(b.dir, "memory", "views", SCOPE, "topics", `${bb.id}.md`)),
      );
      const accessEvents = b.app.memory.store.listMemoryAccessEvents({ scopeId: SCOPE });
      assert.ok(
        accessEvents.some(
          (event) =>
            event.action === "manage" &&
            event.entry_id === bb.id &&
            event.detail === "dream_rollback",
        ),
      );
      // A 未受影响。
      assert.equal(b.app.memory.store.getMemoryEntry(a.id)?.status, "active");

      const again = await api(b, "POST", `/api/v1/memory/dreams/${run.id}/rollback`);
      assert.equal(again.status, 409);
      assert.equal(again.json.error.code, ERROR_CODES.MEMORY_CONFLICT);
    } finally {
      await b.app.close();
    }
  });

  it("7. 回滚不覆盖新版本：合并归档 A/B 后手动更新 A，再回滚 → 跳过 A、恢复 B、撤销新建合并条目", async () => {
    let aId = "";
    let bbId = "";
    let planText = "";
    const runner: MemoryModelRunner = {
      async run(): Promise<MemoryModelResult> {
        return { text: planText, usageTokens: 70, usageSource: "provider", harnessSessionId: null };
      },
    };
    const b = await boot({ runner });
    try {
      const a = addEntry(b, SCOPE, "条目 A", "A 原始正文");
      const bb = addEntry(b, SCOPE, "条目 B", "B 原始正文");
      aId = a.id;
      bbId = bb.id;
      planText = dreamPlan({
        summary: "合并 A 与 B",
        merged: [
          {
            source_entry_ids: [a.id, bb.id],
            type: "user",
            title: "合并条目 C",
            summary: "合并摘要",
            body_md: "合并正文",
            tags: ["合并"],
          },
        ],
      });
      const run = await requestDream(b, SCOPE);
      await b.app.memoryAutomation.tick();
      let finished = await getDream(b, run.id);
      const mergedId = finished.report.created_entry_ids[0] as string;
      assert.ok(finished.report.archived_entry_ids.includes(a.id));
      assert.ok(finished.report.archived_entry_ids.includes(bb.id));
      assert.equal(b.app.memory.store.getMemoryEntry(mergedId)?.status, "active");

      // 回滚前用户修改 A（revision 2 → 3，新版本不应被回滚覆盖）。
      const updated = b.app.memory.updateEntry({ kind: "owner" }, SCOPE, a.id, {
        expected_revision: 2,
        title: "A 手动更新",
        body_md: "A 新正文",
        change_reason: "用户更新",
      });
      assert.equal(updated.entry.revision, 3);

      const res = await api(b, "POST", `/api/v1/memory/dreams/${run.id}/rollback`);
      assert.equal(res.status, 200);
      finished = memoryDreamRunResponseSchema.parse(res.json).dream_run;
      assert.deepEqual(finished.report.rollback.skipped, [a.id]);
      assert.deepEqual(finished.report.rollback.restored, [bb.id]);
      assert.deepEqual(finished.report.rollback.archived, [mergedId]);

      const rowA = b.app.memory.store.getMemoryEntry(aId);
      assert.equal(rowA?.title, "A 手动更新");
      assert.equal(rowA?.body_md, "A 新正文");
      assert.equal(rowA?.revision, 3);
      assert.equal(rowA?.status, "archived");
      const rowB = b.app.memory.store.getMemoryEntry(bbId);
      assert.equal(rowB?.status, "active");
      assert.equal(rowB?.revision, 3);
      assert.equal(rowB?.title, "条目 B");
      assert.equal(rowB?.body_md, "B 原始正文");
      const rowC = b.app.memory.store.getMemoryEntry(mergedId);
      assert.equal(rowC?.status, "archived");
    } finally {
      await b.app.close();
    }
  });

  it("8. mission scope dream 预算：usageTokens 777 → 台账 settled 777/provider、available 正确、mission event memory.updated", async () => {
    const suite = makeRunner(() => ({
      text: dreamPlan({ summary: "使命记忆整理完成" }),
      usageTokens: 777,
      usageSource: "provider",
      harnessSessionId: null,
    }));
    const b = await boot({ runner: suite.runner });
    try {
      const missionId = await createMission(b, "使命整理预算");
      await startMission(b, missionId);
      await patchBudget(b, missionId, 500000);
      const scopeId = `scope_mission_${missionId}`;
      b.app.memory.ensureScopeById(scopeId, {
        kind: "mission",
        owner: "owner",
        name: "使命：使命整理预算",
        access_policy: "granted",
      });
      addEntry(b, scopeId, "使命条目", "使命正文");

      const run = await requestDream(b, scopeId);
      assert.equal(run.status, "pending");
      await b.app.memoryAutomation.tick();
      assert.equal(suite.calls.length, 1);
      const req = suite.calls[0]!;
      assert.equal(req.kind, "dream");
      assert.equal(req.missionId, missionId);
      assert.equal(req.agentId, null);
      assert.equal(req.harnessId, "mock");
      assert.ok(req.userPrompt.includes("NEXUSCORE_MEMORY_DREAM_V1"));

      const finished = await getDream(b, run.id);
      assert.equal(finished.status, "completed");
      assert.equal(finished.report.summary, "使命记忆整理完成");
      assert.equal(finished.report.tokens, 777);
      assert.equal(finished.report.usage_source, "provider");

      const budget = b.app.missionBudget.getView(missionId);
      assert.equal(budget.used_tokens, 777);
      assert.equal(budget.reserved_tokens, 0);
      assert.equal(budget.available_tokens, 500000 - 777);
      const ledger = b.app.store.listMissionUsageLedger(missionId);
      const settled = ledger.find((row) => row.status === "settled");
      assert.ok(settled !== undefined);
      assert.equal(settled.settled_amount, 777);
      assert.equal(settled.source, "provider");
      assert.equal(b.app.store.listMissionUsageLedger(missionId, { status: "reserved" }).length, 0);

      const eventsRes = await api(
        b,
        "GET",
        `/api/v1/missions/${missionId}/events?after_seq=0&limit=500`,
      );
      assert.equal(eventsRes.status, 200);
      const memoryEvent = (eventsRes.json.events as Json[]).find(
        (event) => event.type === "memory.updated" && event.data.source === "autodream",
      );
      assert.ok(memoryEvent !== undefined);
      assert.equal(memoryEvent.data.dream_id, run.id);
      assert.equal(memoryEvent.data.scope_id, scopeId);
      assert.deepEqual(memoryEvent.data.created_entry_ids, []);
      assert.deepEqual(memoryEvent.data.archived_entry_ids, []);
      assert.equal(memoryEvent.data.conflicts_count, 0);
    } finally {
      await b.app.close();
    }
  });

  it("9. mission dream 预算不足不调用（T13）与使命暂停跳过", async () => {
    const suite = makeRunner(() => ({
      text: dreamPlan({ summary: "不应执行" }),
      usageTokens: 10,
      usageSource: "provider",
      harnessSessionId: null,
    }));
    const b = await boot({ runner: suite.runner });
    try {
      // 预算不足：hard_limit 100 < dream 预留 200000。
      const poorId = await createMission(b, "使命整理预算不足");
      await startMission(b, poorId);
      await patchBudget(b, poorId, 100);
      const poorScope = `scope_mission_${poorId}`;
      b.app.memory.ensureScopeById(poorScope, {
        kind: "mission",
        owner: "owner",
        name: "使命：使命整理预算不足",
        access_policy: "granted",
      });
      addEntry(b, poorScope, "使命条目", "正文");
      const poorRun = await requestDream(b, poorScope);
      await b.app.memoryAutomation.tick();
      assert.equal(suite.calls.length, 0);
      const poorFinished = await getDream(b, poorRun.id);
      assert.equal(poorFinished.status, "failed");
      assert.equal(poorFinished.report, null);
      assert.ok(poorFinished.ended_at !== null);
      const poorJob = b.app.memoryAutomation
        .listJobs({ kind: "dream" })
        .find((job) => job.id === poorRun.job_id);
      assert.equal(poorJob?.status, "failed");
      assert.equal(poorJob?.error, "budget_exceeded");
      assert.equal(poorJob?.budget_entry_id, null);
      assert.equal(b.app.store.getMission(poorId)?.status, "budget_blocked");
      const eventsRes = await api(b, "GET", `/api/v1/missions/${poorId}/events?after_seq=0&limit=500`);
      const events = eventsRes.json.events as Json[];
      assert.ok(
        events.some((event) => event.type === "budget.exhausted" && event.data.reason === "hard_limit"),
      );
      assert.equal(b.app.store.listMissionUsageLedger(poorId).length, 0);

      // 使命暂停：手跑 dream 在 tick 时 skipped/cancelled，不调用 runner。
      const pausedId = await createMission(b, "使命整理暂停");
      await startMission(b, pausedId);
      const paused = await api(b, "POST", `/api/v1/missions/${pausedId}/pause`, { body: {} });
      assert.equal(paused.status, 200);
      const pausedScope = `scope_mission_${pausedId}`;
      b.app.memory.ensureScopeById(pausedScope, {
        kind: "mission",
        owner: "owner",
        name: "使命：使命整理暂停",
        access_policy: "granted",
      });
      const pausedRun = await requestDream(b, pausedScope, { reason: "暂停期间手跑" });
      await b.app.memoryAutomation.tick();
      assert.equal(suite.calls.length, 0);
      const pausedFinished = await getDream(b, pausedRun.id);
      assert.equal(pausedFinished.status, "cancelled");
      assert.equal(pausedFinished.report, null);
      assert.ok(pausedFinished.ended_at !== null);
      const pausedJob = b.app.memoryAutomation
        .listJobs({ kind: "dream" })
        .find((job) => job.id === pausedRun.job_id);
      assert.equal(pausedJob?.status, "skipped");
      assert.equal(pausedJob?.error, "mission_paused");
      assert.equal(pausedJob?.budget_entry_id, null);
      assert.equal(b.app.store.listMissionUsageLedger(pausedId).length, 0);
    } finally {
      await b.app.close();
    }
  });

  it("10. recover 与列表 API：租约过期回 pending/failed 且 run 同步；limit 生效、非法 limit 400、未认证/未知 404", async () => {
    const now = "2026-03-01T00:00:00.000Z";
    const suite = makeRunner(() => ({
      text: dreamPlan(),
      usageTokens: 1,
      usageSource: "provider",
      harnessSessionId: null,
    }));
    const b = await boot({ runner: suite.runner, now: () => now });
    try {
      const store = b.app.memory.store;
      const baseJob = {
        kind: "dream",
        scope_id: SCOPE,
        mission_id: null,
        agent_id: null,
        cycle_id: null,
        status: "running",
        result_json: null,
        error_json: null,
        lease_owner: "old-owner",
        lease_expires_at: "2020-01-01T00:00:00.000Z",
        budget_entry_id: null,
        created_at: now,
        updated_at: now,
        started_at: now,
        ended_at: null,
      };
      store.insertMemoryJob({
        ...baseJob,
        id: "job-stale-1",
        idempotency_key: "dream:recover:1",
        payload_json: JSON.stringify({ scope_id: SCOPE, trigger: "manual", reason: null }),
        attempts: 1,
        max_attempts: 2,
      });
      store.insertMemoryDreamRun({
        id: "run-stale-1",
        scope_id: SCOPE,
        job_id: "job-stale-1",
        status: "running",
        report_json: null,
        snapshot_json: null,
        created_at: now,
        started_at: now,
        ended_at: null,
        rolled_back_at: null,
      });
      store.insertMemoryJob({
        ...baseJob,
        id: "job-stale-2",
        idempotency_key: "dream:recover:2",
        payload_json: JSON.stringify({ scope_id: SCOPE, trigger: "manual", reason: null }),
        attempts: 2,
        max_attempts: 2,
      });
      store.insertMemoryDreamRun({
        id: "run-stale-2",
        scope_id: SCOPE,
        job_id: "job-stale-2",
        status: "running",
        report_json: null,
        snapshot_json: null,
        created_at: now,
        started_at: now,
        ended_at: null,
        rolled_back_at: null,
      });

      b.app.memoryAutomation.recover();

      const job1 = store.getMemoryJob("job-stale-1");
      assert.equal(job1?.status, "pending");
      assert.equal(job1?.lease_owner, null);
      assert.equal(job1?.lease_expires_at, null);
      assert.equal(job1?.error_json, "lease_expired");
      const run1 = store.getMemoryDreamRun("run-stale-1");
      assert.equal(run1?.status, "pending");
      assert.equal(run1?.ended_at, null);

      const job2 = store.getMemoryJob("job-stale-2");
      assert.equal(job2?.status, "failed");
      assert.ok(job2?.ended_at !== null);
      const run2 = store.getMemoryDreamRun("run-stale-2");
      assert.equal(run2?.status, "failed");
      assert.ok(run2?.ended_at !== null);
      assert.equal(run2?.report_json, null);

      // 额外插入 3 条 run 以验证列表 limit 与排序（共 5 条）。
      for (let i = 1; i <= 3; i += 1) {
        store.insertMemoryDreamRun({
          id: `run-extra-${i}`,
          scope_id: SCOPE,
          job_id: `job-extra-${i}`,
          status: "pending",
          report_json: null,
          snapshot_json: null,
          created_at: `2026-03-01T00:00:0${i}.000Z`,
          started_at: null,
          ended_at: null,
          rolled_back_at: null,
        });
      }

      const limited = await api(b, "GET", `/api/v1/memory/scopes/${SCOPE}/dreams?limit=1`);
      assert.equal(limited.status, 200);
      const one = memoryDreamRunListResponseSchema.parse(limited.json).dream_runs;
      assert.equal(one.length, 1);
      assert.equal(one[0]?.id, "run-extra-3");

      const limited2 = await api(b, "GET", `/api/v1/memory/scopes/${SCOPE}/dreams?limit=2`);
      assert.equal(limited2.status, 200);
      assert.equal(memoryDreamRunListResponseSchema.parse(limited2.json).dream_runs.length, 2);

      const defaultList = await api(b, "GET", `/api/v1/memory/scopes/${SCOPE}/dreams`);
      assert.equal(defaultList.status, 200);
      assert.equal(memoryDreamRunListResponseSchema.parse(defaultList.json).dream_runs.length, 5);

      for (const bad of ["0", "101", "abc", "1.5"]) {
        const res = await api(b, "GET", `/api/v1/memory/scopes/${SCOPE}/dreams?limit=${bad}`);
        assert.equal(res.status, 400);
        assert.equal(res.json.error.code, ERROR_CODES.VALIDATION_INVALID_REQUEST);
      }

      const unknownScope = await api(b, "GET", "/api/v1/memory/scopes/scope_unknown_xyz/dreams");
      assert.equal(unknownScope.status, 404);
      assert.equal(unknownScope.json.error.code, ERROR_CODES.MEMORY_SCOPE_NOT_FOUND);
      const unknownDream = await api(b, "GET", "/api/v1/memory/dreams/no-such-dream");
      assert.equal(unknownDream.status, 404);
      assert.equal(unknownDream.json.error.code, ERROR_CODES.MEMORY_NOT_FOUND);
      const noToken = await api(b, "GET", `/api/v1/memory/scopes/${SCOPE}/dreams`, { token: null });
      assert.equal(noToken.status, 401);
      assert.equal(suite.calls.length, 0);
    } finally {
      await b.app.close();
    }
  });
});
