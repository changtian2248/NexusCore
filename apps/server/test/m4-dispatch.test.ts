// M4-BE-03a：派单引擎（纯函数）+ 派单服务/团队策略端点测试（真实 HTTP + 临时 dataDir；worker 关闭）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  DEFAULT_DISPATCH_WEIGHTS,
  dispatchDecisionSchema,
  type ProfileObserved,
  type ProfileSubjective,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { estimateReserve, scoreProfile, weightsFor } from "../src/dispatch/engine.js";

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

interface Booted {
  app: AppHandle;
  base: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function boot(): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-m4-dispatch-"));
  roots.push(dir);
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    { teams: { startWorker: false } },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return { app, base: `http://127.0.0.1:${address.port}` };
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

async function withApp(run: (b: Booted) => Promise<void>): Promise<void> {
  const b = await boot();
  try {
    await run(b);
  } finally {
    await b.app.close();
  }
}

interface Fixture {
  teamId: string;
  leadId: string;
  highId: string;
  lowId: string;
}

/** lead（m-mid）+ 高质量成员（m-high）+ 低成本成员（m-low），全部 mock 适配器。 */
async function makeTeam(b: Booted): Promise<Fixture> {
  const parent = await api(b, "POST", "/api/v1/sessions", {
    body: { harness: "mock", title: "parent" },
  });
  assert.equal(parent.status, 201);
  const created = await api(b, "POST", "/api/v1/teams", {
    body: {
      name: "派单队",
      parent_session_id: parent.json.session.id as string,
      lead: { name: "lead", harness_id: "mock", model: "m-mid" },
      members: [
        { name: "高质", harness_id: "mock", model: "m-high" },
        { name: "省钱", harness_id: "mock", model: "m-low" },
      ],
    },
  });
  assert.equal(created.status, 201);
  const members = created.json.members as Json[];
  assert.equal(members.length, 3);
  return {
    teamId: created.json.team.id as string,
    leadId: members[0].id as string,
    highId: members[1].id as string,
    lowId: members[2].id as string,
  };
}

async function setProfile(
  b: Booted,
  model: string,
  ratings: { quality: number; speed: number; cost: number },
  extra: Partial<ProfileSubjective> = {},
): Promise<void> {
  const res = await api(b, "POST", "/api/v1/profiles", {
    body: {
      harness_id: "mock",
      model,
      label: `${model} 画像`,
      subjective: {
        ratings,
        strengths: [],
        weaknesses: [],
        best_for: [],
        notes: "",
        flagship: false,
        ...extra,
      },
    },
  });
  assert.equal(res.status, 201);
}

const subjectiveOf = (
  ratings: { quality: number; speed: number; cost: number },
  extra: Partial<ProfileSubjective> = {},
): ProfileSubjective => ({
  ratings,
  strengths: [],
  weaknesses: [],
  best_for: [],
  notes: "",
  flagship: false,
  ...extra,
});

const observedOf = (sampleCount: number, avgTokens: number | null): ProfileObserved => ({
  sample_count: sampleCount,
  success_count: sampleCount,
  failure_count: 0,
  avg_tokens: avgTokens,
  p90_tokens: avgTokens,
  avg_duration_ms: null,
  avg_tool_calls: null,
  retries: 0,
  last_used_at: null,
  versions: [],
  updated_at: "2026-12-18T00:00:00.000Z",
});

describe("M4 派单引擎（纯函数）", () => {
  it("1. weightsFor：四种策略默认权重 + custom 覆盖 + 全 0 回退", () => {
    assert.deepEqual(weightsFor("balanced"), DEFAULT_DISPATCH_WEIGHTS.balanced);
    assert.deepEqual(weightsFor("quality"), DEFAULT_DISPATCH_WEIGHTS.quality);
    assert.deepEqual(weightsFor("budget"), DEFAULT_DISPATCH_WEIGHTS.budget);
    assert.deepEqual(weightsFor("reserve_flagship"), DEFAULT_DISPATCH_WEIGHTS.reserve_flagship);
    assert.deepEqual(weightsFor("balanced", { quality: 0.6, cost: 0.2, speed: 0.2 }), {
      quality: 0.6,
      cost: 0.2,
      speed: 0.2,
    });
    assert.deepEqual(weightsFor("quality", { quality: 0, cost: 0, speed: 0 }), DEFAULT_DISPATCH_WEIGHTS.quality);
    assert.deepEqual(weightsFor("quality", null), DEFAULT_DISPATCH_WEIGHTS.quality);
  });

  it("2. scoreProfile：加权得分、旗舰扣分、taskKind 命中 best_for", () => {
    const subjective = subjectiveOf({ quality: 5, cost: 2, speed: 3 });
    const base = scoreProfile({ subjective, weights: weightsFor("balanced"), strategy: "balanced" });
    assert.equal(base.score, 0.7);
    assert.ok(base.reasons[0]?.includes("策略 balanced"));

    const flagship = scoreProfile({
      subjective: subjectiveOf({ quality: 5, cost: 2, speed: 3 }, { flagship: true }),
      weights: weightsFor("reserve_flagship"),
      strategy: "reserve_flagship",
    });
    assert.equal(flagship.score, 0.2);
    assert.ok(flagship.reasons.some((r) => r.includes("旗舰")));

    const hit = scoreProfile({
      subjective: subjectiveOf({ quality: 5, cost: 2, speed: 3 }, { best_for: ["质量优先"] }),
      weights: weightsFor("balanced"),
      strategy: "balanced",
      taskKind: "质量优先的核心任务",
    });
    assert.equal(hit.score, 0.8);
    assert.ok(hit.reasons.some((r) => r.includes("best_for")));

    const miss = scoreProfile({
      subjective: subjectiveOf({ quality: 5, cost: 2, speed: 3 }, { best_for: ["质量优先"] }),
      weights: weightsFor("balanced"),
      strategy: "balanced",
      taskKind: "完全无关的杂活",
    });
    assert.equal(miss.score, 0.7);
    assert.ok(!miss.reasons.some((r) => r.includes("best_for")));
  });

  it("3. estimateReserve：小样本贴先验（B3），无样本按未知预留", () => {
    // 旧预期是 2 个样本就只预留 1500——那正是任务书点名的「预留 3000 放行
    // 5000 万」。现在先验权重 8，2 个小样本只把预留从 1000 万拉到约 800 万。
    const known = estimateReserve(observedOf(2, 1000), 10_000_000);
    assert.deepEqual(known, { unknown_usage: true, avg_tokens: 1000, reserved_tokens: 8_000_300 });
    const unknown = estimateReserve(observedOf(0, null), 10_000_000);
    assert.deepEqual(unknown, { unknown_usage: true, avg_tokens: null, reserved_tokens: 10_000_000 });
  });
});

describe("M4 派单端点", () => {
  it("4. recommend 基本：quality 选高质、budget 选省钱，decision 过 schema", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      await setProfile(b, "m-high", { quality: 5, speed: 3, cost: 2 });
      await setProfile(b, "m-low", { quality: 2, speed: 4, cost: 5 });

      const q = await api(b, "POST", "/api/v1/dispatch/recommend", {
        body: { team_id: f.teamId, strategy: "quality" },
      });
      assert.equal(q.status, 200);
      const decision = dispatchDecisionSchema.parse(q.json.decision);
      assert.equal(decision.recommended_member_id, f.highId);
      const high = decision.candidates.find((c) => c.member_id === f.highId);
      const low = decision.candidates.find((c) => c.member_id === f.lowId);
      assert.ok(high && low, "两名成员都应在 candidates 中");
      assert.ok(high.score > low.score);
      for (const candidate of [...decision.candidates, ...decision.excluded]) {
        assert.ok(candidate.reasons.length > 0, "reasons 不能为空");
      }

      const budget = await api(b, "POST", "/api/v1/dispatch/recommend", {
        body: { team_id: f.teamId, strategy: "budget" },
      });
      assert.equal(budget.status, 200);
      const budgetDecision = dispatchDecisionSchema.parse(budget.json.decision);
      assert.equal(budgetDecision.recommended_member_id, f.lowId);
      assert.equal(budgetDecision.candidates[0]?.member_id, f.lowId);
      assert.equal(budgetDecision.budget.allowed, true);
      assert.equal(budgetDecision.task_id, null);
      assert.equal(budgetDecision.locked_member_id, null);
    });
  });

  it("5. 约束排除：暂停成员 + exclude_member_ids", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      b.app.store.updateTeamMember(f.highId, {
        status: "suspended",
        updated_at: new Date().toISOString(),
      });

      const res = await api(b, "POST", "/api/v1/dispatch/recommend", {
        body: { team_id: f.teamId, exclude_member_ids: [f.lowId] },
      });
      assert.equal(res.status, 200);
      const excluded = res.json.decision.excluded as Json[];
      const paused = excluded.find((c) => c.member_id === f.highId);
      assert.ok(paused, "暂停成员应进 excluded");
      assert.ok(paused.blockers.some((x: Json) => x.code === "member_unavailable"));
      const dropped = excluded.find((c) => c.member_id === f.lowId);
      assert.ok(dropped, "被排除成员应进 excluded");
      assert.ok(dropped.blockers.some((x: Json) => x.code === "excluded"));
      assert.equal(res.json.decision.recommended_member_id, f.leadId);
    });
  });

  it("6. 任务锁定：锁定成员即使质量分低也是唯一推荐", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      await setProfile(b, "m-high", { quality: 5, speed: 3, cost: 2 });
      await setProfile(b, "m-low", { quality: 2, speed: 4, cost: 5 });
      const task = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: {
          title: "写一个模块",
          description: "实现并自测",
          assignee_member_id: f.lowId,
        },
      });
      assert.equal(task.status, 201);

      const res = await api(b, "POST", "/api/v1/dispatch/recommend", {
        body: { team_id: f.teamId, task_id: task.json.task.id as string, strategy: "quality" },
      });
      assert.equal(res.status, 200);
      const decision = res.json.decision as Json;
      assert.equal(decision.locked_member_id, f.lowId);
      assert.equal(decision.recommended_member_id, f.lowId);
      assert.equal(decision.candidates.length, 1);
      assert.equal(decision.task_kind, "work"); // B8：类别不再拿标题冒充
      const others = decision.excluded as Json[];
      assert.ok(others.some((c) => c.member_id === f.highId));
      for (const c of others) {
        assert.ok(c.blockers.some((x: Json) => x.code === "task_locked"));
      }
    });
  });

  it("7. manual 策略：无锁定无推荐，有锁定则推荐锁定成员", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      const res = await api(b, "POST", "/api/v1/dispatch/recommend", {
        body: { team_id: f.teamId, strategy: "manual" },
      });
      assert.equal(res.status, 200);
      const decision = res.json.decision as Json;
      assert.equal(decision.recommended_member_id, null);
      assert.deepEqual(decision.candidates, []);
      assert.equal(decision.excluded.length, 3);
      for (const c of decision.excluded as Json[]) {
        assert.ok(c.blockers.some((x: Json) => x.code === "manual"));
      }
      assert.equal(decision.budget.allowed, false);
      assert.ok(typeof decision.budget.reason === "string" && decision.budget.reason.length > 0);

      const task = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "手动任务", description: "指定成员", assignee_member_id: f.highId },
      });
      assert.equal(task.status, 201);
      const locked = await api(b, "POST", "/api/v1/dispatch/recommend", {
        body: { team_id: f.teamId, task_id: task.json.task.id as string, strategy: "manual" },
      });
      assert.equal(locked.status, 200);
      assert.equal(locked.json.decision.recommended_member_id, f.highId);
    });
  });

  it("8. 预算阻断：硬上限 500 / 已预留 450 → 全部 budget_exceeded", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      const now = new Date().toISOString();
      b.app.store.upsertTeamBudget({
        team_id: f.teamId,
        hard_cap_tokens: 500,
        soft_cap_tokens: null,
        unknown_reserve_tokens: 100,
        created_at: now,
        updated_at: now,
      });
      b.app.store.insertBudgetReservation({
        id: "resv-1",
        team_id: f.teamId,
        member_id: f.leadId,
        task_id: null,
        attempt_id: null,
        turn_id: null,
        reserved_tokens: 450,
        settled_tokens: null,
        status: "reserved",
        created_at: now,
        updated_at: now,
      });

      const res = await api(b, "POST", "/api/v1/dispatch/recommend", {
        body: { team_id: f.teamId },
      });
      assert.equal(res.status, 200);
      const decision = dispatchDecisionSchema.parse(res.json.decision);
      assert.equal(decision.recommended_member_id, null);
      assert.equal(decision.candidates.length, 0);
      assert.equal(decision.excluded.length, 3);
      for (const c of decision.excluded) {
        assert.ok(c.blockers.some((x) => x.code === "budget_exceeded"));
      }
      assert.equal(decision.budget.allowed, false);
      assert.equal(decision.budget.available_tokens, 50);
      assert.equal(decision.budget.hard_cap_tokens, 500);
      assert.equal(decision.budget.reserved_tokens, 450);
    });
  });

  it("9. 团队策略 API：默认视图 / PATCH 生效 / 权重全 0 → 400 / ghost → 404", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      const def = await api(b, "GET", `/api/v1/teams/${f.teamId}/policy`);
      assert.equal(def.status, 200);
      assert.equal(def.json.policy.strategy, "balanced");
      assert.equal(def.json.policy.weights, null);
      assert.equal(def.json.policy.default_auto_dispatch, false);
      assert.equal(def.json.policy.isolation_mode, "auto");
      // A7：默认不自动合并，没问过人就不合进主干。
      assert.equal(def.json.policy.auto_merge, false);

      const patched = await api(b, "PATCH", `/api/v1/teams/${f.teamId}/policy`, {
        body: {
          strategy: "quality",
          weights: { quality: 0.6, cost: 0.2, speed: 0.2 },
          default_auto_dispatch: true,
        },
      });
      assert.equal(patched.status, 200);
      assert.equal(patched.json.policy.strategy, "quality");
      assert.deepEqual(patched.json.policy.weights, { quality: 0.6, cost: 0.2, speed: 0.2 });
      assert.equal(patched.json.policy.default_auto_dispatch, true);

      const again = await api(b, "GET", `/api/v1/teams/${f.teamId}/policy`);
      assert.equal(again.json.policy.strategy, "quality");
      assert.equal(again.json.policy.default_auto_dispatch, true);

      const cleared = await api(b, "PATCH", `/api/v1/teams/${f.teamId}/policy`, {
        body: { weights: null },
      });
      assert.equal(cleared.status, 200);
      assert.equal(cleared.json.policy.weights, null);

      const invalid = await api(b, "PATCH", `/api/v1/teams/${f.teamId}/policy`, {
        body: { weights: { quality: 0, cost: 0, speed: 0 } },
      });
      assert.equal(invalid.status, 400);
      assert.equal(codeOf(invalid.json), "NXC-VALIDATION-INVALID_REQUEST");

      const ghost = await api(b, "GET", "/api/v1/teams/ghost/policy");
      assert.equal(ghost.status, 404);
      assert.equal(codeOf(ghost.json), "NXC-TEAM-NOT_FOUND");
    });
  });

  it("10. 404 / 鉴权：ghost 团队、未知 task_id、无 Bearer", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      const ghost = await api(b, "POST", "/api/v1/dispatch/recommend", { body: { team_id: "ghost" } });
      assert.equal(ghost.status, 404);
      assert.equal(codeOf(ghost.json), "NXC-TEAM-NOT_FOUND");

      const missingTask = await api(b, "POST", "/api/v1/dispatch/recommend", {
        body: { team_id: f.teamId, task_id: "ghost-task" },
      });
      assert.equal(missingTask.status, 404);
      assert.equal(codeOf(missingTask.json), "NXC-TEAM-TASK_NOT_FOUND");

      const noAuth = await api(b, "POST", "/api/v1/dispatch/recommend", {
        body: { team_id: f.teamId },
        token: null,
      });
      assert.equal(noAuth.status, 401);
      assert.equal(codeOf(noAuth.json), "NXC-AUTH-UNAUTHORIZED");
    });
  });
});
