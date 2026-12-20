// CT2-BE-03：使命预算池（周期 / 预留 / 结算 / 释放 / 增额审批 / 全局池 / 上游耗尽）测试。
// 真实 HTTP + 临时 dataDir；team worker 与 mission worker 都关闭；时钟可控。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  missionBudgetSummarySchema,
  missionBudgetViewSchema,
  missionUsageLedgerEntrySchema,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";

const TOKEN = "test-token";
const roots: string[] = [];

after(() => {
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
  advance(ms: number): void;
  nowIso(): string;
}

async function boot(): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct2-budget-"));
  roots.push(dir);
  // 2026-01-07 是周三：所在自然周为 2026-01-05（周一）~ 2026-01-12。
  let current = Date.parse("2026-01-07T12:00:00.000Z");
  const now = (): string => new Date(current).toISOString();
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false, service: { now }, worker: { now } },
      ct2: { decisions: { now }, budget: { now } },
    },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return {
    app,
    base: `http://127.0.0.1:${address.port}`,
    advance: (ms: number) => {
      current += ms;
    },
    nowIso: now,
  };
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

function codeOf(json: Json): string {
  return json?.error?.code ?? "";
}

function missionBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "使命 CT2 预算",
    purpose: "验证使命预算池",
    objective: "跑通预算预留 / 结算 / 增额全流程",
    deadline: null,
    review_interval: null,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "free_evolution",
    behavior_tendency: "independent_partner",
    resource_strategy: "lean",
    ...overrides,
  };
}

/** 建使命并 start（draft → ready），让预算阻塞路径可触发。 */
async function createMission(
  b: Booted,
  overrides: Record<string, unknown> = {},
  start = true,
): Promise<string> {
  const res = await api(b, "POST", "/api/v1/missions", { body: missionBody(overrides) });
  assert.equal(res.status, 201);
  const id = res.json.mission.id as string;
  if (start) {
    const started = await api(b, "POST", `/api/v1/missions/${id}/start`, { body: {} });
    assert.equal(started.status, 200);
  }
  return id;
}

async function getBudget(b: Booted, missionId: string): Promise<Json> {
  const res = await api(b, "GET", `/api/v1/missions/${missionId}/budget`);
  assert.equal(res.status, 200);
  missionBudgetViewSchema.parse(res.json);
  return res.json;
}

async function patchBudget(b: Booted, missionId: string, body: unknown): Promise<Json> {
  const res = await api(b, "PATCH", `/api/v1/missions/${missionId}/budget`, { body });
  assert.equal(res.status, 200);
  missionBudgetViewSchema.parse(res.json);
  return res.json;
}

async function events(b: Booted, missionId: string): Promise<Json[]> {
  const res = await api(b, "GET", `/api/v1/missions/${missionId}/events?after_seq=0&limit=500`);
  assert.equal(res.status, 200);
  return res.json.events as Json[];
}

async function eventTypes(b: Booted, missionId: string): Promise<string[]> {
  return (await events(b, missionId)).map((event) => event.type as string);
}

function missionStatus(b: Booted, missionId: string): string {
  const row = b.app.store.getMission(missionId);
  if (row === undefined) throw new Error("使命不存在");
  return row.status;
}

describe("CT2 使命预算池", () => {
  it("1. 默认视图：frontier → none / 无上限；lean → weekly；GET /budget 过 schema", async () => {
    const b = await boot();
    try {
      const frontier = await createMission(b, { resource_strategy: "frontier" });
      const frontierView = await getBudget(b, frontier);
      assert.equal(frontierView.pool.period, "none");
      assert.equal(frontierView.strategy, "frontier");
      assert.equal(frontierView.hard_limit_tokens, null);
      assert.equal(frontierView.soft_limit_tokens, null);
      assert.equal(frontierView.available_tokens, null);
      assert.equal(frontierView.hard_limit_reached, false);
      assert.equal(frontierView.global_pool, null);

      const lean = await createMission(b, { resource_strategy: "lean" });
      const leanView = await getBudget(b, lean);
      assert.equal(leanView.pool.period, "weekly");
      assert.equal(leanView.hard_limit_tokens, null);
      assert.equal(leanView.current_period.period_start, "2026-01-05T00:00:00.000Z");
      assert.equal(leanView.current_period.period_end, "2026-01-12T00:00:00.000Z");
      assert.equal(leanView.current_period.used_tokens, 0);

      const summary = b.app.missionBudget.getSummary(lean);
      missionBudgetSummarySchema.parse(summary);
      assert.equal(summary.pools.length, 1);
      assert.equal(summary.periods.length, 1);
    } finally {
      await b.app.close();
    }
  });

  it("2. PATCH budget：设上限 / 取消上限 / 非法 body 400 / archived 409", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);
      const limited = await patchBudget(b, id, { hard_limit_tokens: 1000 });
      assert.equal(limited.hard_limit_tokens, 1000);
      assert.equal(limited.soft_limit_tokens, 800);
      assert.equal(limited.available_tokens, 1000);
      assert.equal(limited.pool.hard_limit, 1000);

      const unlimited = await patchBudget(b, id, { hard_limit_tokens: null });
      assert.equal(unlimited.hard_limit_tokens, null);
      assert.equal(unlimited.soft_limit_tokens, null);
      assert.equal(unlimited.available_tokens, null);

      for (const bad of [{ hard_limit_tokens: -1 }, { hard_limit_tokens: 1.5 }, {}, { bogus: 1 }]) {
        const res = await api(b, "PATCH", `/api/v1/missions/${id}/budget`, { body: bad });
        assert.equal(res.status, 400, JSON.stringify(bad));
        assert.equal(codeOf(res.json), "NXC-VALIDATION-INVALID_REQUEST");
      }

      const archivedId = await createMission(b);
      const stopped = await api(b, "POST", `/api/v1/missions/${archivedId}/stop`, { body: {} });
      assert.equal(stopped.status, 200);
      const onArchived = await api(b, "PATCH", `/api/v1/missions/${archivedId}/budget`, {
        body: { hard_limit_tokens: 100 },
      });
      assert.equal(onArchived.status, 409);
      assert.equal(codeOf(onArchived.json), "NXC-MISSION-INVALID_STATE");
    } finally {
      await b.app.close();
    }
  });

  it("3. 预留 → 结算（已知用量）+ 事件 + 重复结算 400", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);
      await patchBudget(b, id, { hard_limit_tokens: 1000 });

      const reserved = b.app.missionBudget.reserve(id, { tokens: 400, source: "provider" });
      assert.equal(reserved.ok, true);
      if (!reserved.ok) throw new Error("预留应成功");
      missionUsageLedgerEntrySchema.parse(reserved.entry);
      assert.equal(reserved.entry.kind, "reserve");
      assert.equal(reserved.entry.status, "reserved");
      assert.equal(reserved.view.reserved_tokens, 400);
      assert.equal(reserved.view.available_tokens, 600);

      const settled = b.app.missionBudget.settle(id, reserved.entry.id, {
        tokens: 300,
        source: "provider",
      });
      assert.equal(settled.entry.status, "settled");
      assert.equal(settled.entry.settled_amount, 300);
      assert.equal(settled.view.reserved_tokens, 0);
      assert.equal(settled.view.used_tokens, 300);
      assert.equal(settled.view.available_tokens, 700);

      const types = await eventTypes(b, id);
      assert.equal(types.includes("budget.reserved"), true);
      assert.equal(types.includes("budget.settled"), true);

      assert.throws(
        () => b.app.missionBudget.settle(id, reserved.entry.id, { tokens: 100 }),
        (error: unknown) =>
          error instanceof Error &&
          (error as { code?: string }).code === "NXC-BUDGET-INVALID" &&
          (error as { status?: number }).status === 400,
      );
    } finally {
      await b.app.close();
    }
  });

  it("4. 释放：reserved 归零、used 不变、账本 released 且 settled_amount 0", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);
      await patchBudget(b, id, { hard_limit_tokens: 1000 });

      const reserved = b.app.missionBudget.reserve(id, { tokens: 200, source: "estimate" });
      if (!reserved.ok) throw new Error("预留应成功");
      const released = b.app.missionBudget.release(id, reserved.entry.id);
      assert.equal(released.entry.status, "released");
      assert.equal(released.entry.settled_amount, 0);
      assert.equal(released.view.reserved_tokens, 0);
      assert.equal(released.view.used_tokens, 0);
      assert.equal(released.view.available_tokens, 1000);
    } finally {
      await b.app.close();
    }
  });

  it("5. 未知用量保守结算：按预留额结算，unknown_usage_tokens 计入视图", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);
      await patchBudget(b, id, { hard_limit_tokens: 1000 });

      const reserved = b.app.missionBudget.reserve(id, { tokens: 500, source: "unknown" });
      if (!reserved.ok) throw new Error("预留应成功");
      const settled = b.app.missionBudget.settle(id, reserved.entry.id);
      assert.equal(settled.entry.status, "settled");
      assert.equal(settled.entry.settled_amount, 500);
      assert.equal(settled.entry.source, "unknown");
      assert.equal(settled.view.unknown_usage_tokens, 500);
      assert.equal(settled.view.used_tokens, 500);
      assert.equal(settled.view.available_tokens, 500);
    } finally {
      await b.app.close();
    }
  });

  it("6. 超硬上限：reserve 失败 + budget_blocked + budget.exhausted(hard_limit) + 预算不变", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);
      await patchBudget(b, id, { hard_limit_tokens: 1000 });

      const first = b.app.missionBudget.reserve(id, { tokens: 900, source: "provider" });
      assert.equal(first.ok, true);

      const second = b.app.missionBudget.reserve(id, { tokens: 200, source: "provider" });
      assert.equal(second.ok, false);
      if (second.ok) throw new Error("应超限");
      assert.equal(second.code, "budget_exceeded");
      assert.equal(second.view.reserved_tokens, 900);
      assert.equal(second.view.hard_limit_reached, false);

      assert.equal(missionStatus(b, id), "budget_blocked");
      const exhausted = (await events(b, id)).filter((event) => event.type === "budget.exhausted");
      assert.equal(exhausted.length, 1);
      assert.equal(exhausted[0]?.data.reason, "hard_limit");
    } finally {
      await b.app.close();
    }
  });

  it("7. 软提醒：soft_limit_reached 为真而 hard_limit_reached 为假", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);
      await patchBudget(b, id, { hard_limit_tokens: 1000 });
      const reserved = b.app.missionBudget.reserve(id, { tokens: 850, source: "provider" });
      if (!reserved.ok) throw new Error("预留应成功");
      assert.equal(reserved.view.soft_limit_reached, true);
      assert.equal(reserved.view.hard_limit_reached, false);
      assert.equal(reserved.view.available_tokens, 150);
    } finally {
      await b.app.close();
    }
  });

  it("8. 周期重置：下周新周期清零不结转，旧周期保留", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);
      await patchBudget(b, id, { hard_limit_tokens: 1000 });
      const reserved = b.app.missionBudget.reserve(id, { tokens: 600, source: "provider" });
      if (!reserved.ok) throw new Error("预留应成功");
      assert.equal(reserved.view.reserved_tokens, 600);

      b.advance(7 * 86400000); // → 2026-01-14（下一周）
      const view = await getBudget(b, id);
      assert.equal(view.current_period.period_start, "2026-01-12T00:00:00.000Z");
      assert.equal(view.current_period.period_end, "2026-01-19T00:00:00.000Z");
      assert.equal(view.used_tokens, 0);
      assert.equal(view.reserved_tokens, 0);
      assert.equal(view.hard_limit_tokens, 1000);
      assert.equal(view.soft_limit_tokens, 800);
      assert.equal(view.granted_extra_tokens, 0);

      const periods = b.app.store.listBudgetPeriods(id);
      assert.equal(periods.length, 2);
      assert.equal(
        periods.some((period) => period.period_start === "2026-01-05T00:00:00.000Z"),
        true,
      );
    } finally {
      await b.app.close();
    }
  });

  it("9. 增额申请 + 批准：hard 1000→1500、grant 记账、budget_blocked 恢复 ready", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);
      await patchBudget(b, id, { hard_limit_tokens: 1000 });
      b.app.missionBudget.reserve(id, { tokens: 900, source: "provider" });
      const blocked = b.app.missionBudget.reserve(id, { tokens: 200, source: "provider" });
      assert.equal(blocked.ok, false);
      assert.equal(missionStatus(b, id), "budget_blocked");

      const requested = await api(b, "POST", `/api/v1/missions/${id}/budget/increase`, {
        body: { amount_tokens: 500, reason: "需要更多额度" },
      });
      assert.equal(requested.status, 201);
      const decision = requested.json.decision as Json;
      assert.equal(decision.kind, "budget_increase");
      assert.equal(decision.cost_impact_tokens, 500);
      assert.equal(decision.status, "pending");
      assert.equal((await eventTypes(b, id)).includes("budget.increase_requested"), true);

      const responded = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${decision.id}/respond`,
        { body: { response: "approve", option_id: "approve" } },
      );
      assert.equal(responded.status, 200);
      assert.equal(responded.json.decision.status, "approved");

      const view = await getBudget(b, id);
      assert.equal(view.hard_limit_tokens, 1500);
      assert.equal(view.soft_limit_tokens, 1200);
      assert.equal(view.granted_extra_tokens, 500);
      assert.equal(missionStatus(b, id), "ready");

      const types = await eventTypes(b, id);
      assert.equal(types.includes("budget.increase_granted"), true);
      const resumed = (await events(b, id)).filter((event) => event.type === "mission.resumed");
      assert.equal(resumed.some((event) => event.data.reason === "budget_granted"), true);
    } finally {
      await b.app.close();
    }
  });

  it("10. 拒绝 / 过期 / 重放：无 grant 或只 grant 一次", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);
      await patchBudget(b, id, { hard_limit_tokens: 1000 });

      // 拒绝
      const rejected = await api(b, "POST", `/api/v1/missions/${id}/budget/increase`, {
        body: { amount_tokens: 500, reason: "想加额度" },
      });
      assert.equal(rejected.status, 201);
      const rejectRes = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${rejected.json.decision.id}/respond`,
        { body: { response: "reject" } },
      );
      assert.equal(rejectRes.status, 200);
      assert.equal(rejectRes.json.decision.status, "rejected");
      assert.equal((await getBudget(b, id)).hard_limit_tokens, 1000);
      assert.equal(
        b.app.store.listMissionUsageLedger(id).filter((row) => row.kind === "grant").length,
        0,
      );

      // 过期
      const expired = await api(b, "POST", `/api/v1/missions/${id}/decisions`, {
        body: {
          kind: "budget_increase",
          title: "过期增额",
          cost_impact_tokens: 500,
          expires_at: "2020-01-01T00:00:00.000Z",
        },
      });
      assert.equal(expired.status, 201);
      const expiredRes = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${expired.json.decision.id}/respond`,
        { body: { response: "approve" } },
      );
      assert.equal(expiredRes.status, 409);
      assert.equal(codeOf(expiredRes.json), "NXC-DECISION-EXPIRED");
      assert.equal(
        b.app.store.listMissionUsageLedger(id).filter((row) => row.kind === "grant").length,
        0,
      );

      // 批准后重放
      const approved = await api(b, "POST", `/api/v1/missions/${id}/budget/increase`, {
        body: { amount_tokens: 500, reason: "确实需要" },
      });
      const decisionId = approved.json.decision.id as string;
      const first = await api(b, "POST", `/api/v1/missions/${id}/decisions/${decisionId}/respond`, {
        body: { response: "approve" },
      });
      assert.equal(first.status, 200);
      const replay = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${decisionId}/respond`,
        { body: { response: "approve" } },
      );
      assert.equal(replay.status, 409);
      assert.equal(codeOf(replay.json), "NXC-DECISION-INVALID_STATE");
      assert.equal(
        b.app.store.listMissionUsageLedger(id).filter((row) => row.kind === "grant").length,
        1,
      );
      assert.equal((await getBudget(b, id)).hard_limit_tokens, 1500);
    } finally {
      await b.app.close();
    }
  });

  it("11. 上游额度耗尽（D-039 ③）：budget_blocked + PATCH 后恢复 ready", async () => {
    const b = await boot();
    try {
      const id = await createMission(b, { resource_strategy: "frontier" });
      const view = b.app.missionBudget.markUpstreamExhausted(id, { message: "quota exceeded" });
      missionBudgetViewSchema.parse(view);
      assert.equal(view.hard_limit_tokens, null);
      assert.equal(view.available_tokens, null);
      assert.equal(missionStatus(b, id), "budget_blocked");

      const exhausted = (await events(b, id)).filter((event) => event.type === "budget.exhausted");
      assert.equal(exhausted.length, 1);
      assert.equal(exhausted[0]?.data.reason, "upstream_quota");
      assert.equal(exhausted[0]?.data.message, "quota exceeded");

      const patched = await patchBudget(b, id, { hard_limit_tokens: 2000 });
      assert.equal(patched.hard_limit_tokens, 2000);
      assert.equal(missionStatus(b, id), "ready");
      const resumed = (await events(b, id)).filter((event) => event.type === "mission.resumed");
      assert.equal(resumed.some((event) => event.data.reason === "budget_updated"), true);
    } finally {
      await b.app.close();
    }
  });

  it("12. 全局共享池（D-039 ②）：先到先得，B 使命超限被阻塞", async () => {
    const b = await boot();
    try {
      const ts = b.nowIso();
      b.app.store.insertResourcePool({
        id: "global-tokens-pool",
        scope: "global",
        mission_id: null,
        name: "共享池",
        metric: "tokens",
        hard_limit: 1000,
        period: "none",
        reset_at: null,
        created_at: ts,
        updated_at: ts,
      });

      const missionA = await createMission(b, { resource_strategy: "frontier" });
      const missionB = await createMission(b);

      const a = b.app.missionBudget.reserve(missionA, { tokens: 700, source: "provider" });
      assert.equal(a.ok, true);

      const bRes = b.app.missionBudget.reserve(missionB, { tokens: 400, source: "provider" });
      assert.equal(bRes.ok, false);
      if (bRes.ok) throw new Error("应超全局池");
      assert.equal(bRes.code, "budget_exceeded");
      assert.equal(missionStatus(b, missionB), "budget_blocked");

      const exhausted = (await events(b, missionB)).filter(
        (event) => event.type === "budget.exhausted",
      );
      assert.equal(exhausted.length, 1);
      assert.equal(exhausted[0]?.data.reason, "shared_pool_exhausted");

      const viewB = await getBudget(b, missionB);
      assert.notEqual(viewB.global_pool, null);
      assert.equal(viewB.global_pool.hard_limit, 1000);

      if (!a.ok) throw new Error("A 预留应成功");
      b.app.missionBudget.settle(missionA, a.entry.id, { tokens: 700, source: "provider" });
      const global = b.app.store.sumGlobalLedger();
      assert.equal(global.used, 700);
      assert.equal(global.reserved, 0);
    } finally {
      await b.app.close();
    }
  });

  it("13. 401 / 404：无 token 与不存在的使命", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);

      const noTokenGet = await api(b, "GET", `/api/v1/missions/${id}/budget`, { token: null });
      assert.equal(noTokenGet.status, 401);
      const noTokenPatch = await api(b, "PATCH", `/api/v1/missions/${id}/budget`, {
        body: { hard_limit_tokens: 10 },
        token: null,
      });
      assert.equal(noTokenPatch.status, 401);

      const missing = await api(b, "GET", "/api/v1/missions/nope/budget");
      assert.equal(missing.status, 404);
      assert.equal(codeOf(missing.json), "NXC-MISSION-NOT_FOUND");

      const missingPatch = await api(b, "PATCH", "/api/v1/missions/nope/budget", {
        body: { hard_limit_tokens: 10 },
      });
      assert.equal(missingPatch.status, 404);

      missionBudgetViewSchema.parse(await getBudget(b, id));
    } finally {
      await b.app.close();
    }
  });
});
