// M4-BE-03b：worker 自动派单 + 重派/交接 + 任务视图扩展（真实 HTTP + 临时 dataDir；worker 手动 tick）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { ProfileSubjective } from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { scoreProfile, weightsFor } from "../src/dispatch/engine.js";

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
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-m4-worker-"));
  roots.push(dir);
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    { teams: { startWorker: false, worker: { backoffBaseMs: 0 } } },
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
  highSession: string;
  lowSession: string;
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
  // M4-BE-05：隔离层需要工作区路径；给每个成员会话一个临时空工作区（非 Git → copy 隔离）。
  const workspace = mkdtempSync(join(tmpdir(), "nexuscore-m4-worker-ws-"));
  roots.push(workspace);
  for (const member of members) {
    const row = b.app.store.getTeamMember(member.id as string);
    if (row !== undefined) b.app.store.updateSession(row.session_id, { workspace_path: workspace });
  }
  return {
    teamId: created.json.team.id as string,
    leadId: members[0].id as string,
    highId: members[1].id as string,
    lowId: members[2].id as string,
    highSession: members[1].session_id as string,
    lowSession: members[2].session_id as string,
  };
}

// 画像拉开差距：high 三项全 5、low 三项全 1，任何策略下 high 都应胜出（lead 用默认画像居中）。
const HIGH = { quality: 5, speed: 5, cost: 5 };
const LOW = { quality: 1, speed: 1, cost: 1 };

async function setProfile(
  b: Booted,
  model: string,
  ratings: { quality: number; speed: number; cost: number },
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
      } satisfies ProfileSubjective,
    },
  });
  assert.equal(res.status, 201);
}

async function makeTeamWithProfiles(b: Booted): Promise<Fixture> {
  const f = await makeTeam(b);
  await setProfile(b, "m-high", HIGH);
  await setProfile(b, "m-low", LOW);
  return f;
}

/** 按策略纯函数算期望胜出者（与引擎同源，避免硬编码）。 */
function expectedWinner(strategy: "balanced" | "quality"): "high" | "low" {
  const weights = weightsFor(strategy);
  const high = scoreProfile({
    subjective: { ratings: HIGH, strengths: [], weaknesses: [], best_for: [], notes: "", flagship: false },
    weights,
    strategy,
  }).score;
  const low = scoreProfile({
    subjective: { ratings: LOW, strengths: [], weaknesses: [], best_for: [], notes: "", flagship: false },
    weights,
    strategy,
  }).score;
  return high >= low ? "high" : "low";
}

async function getTask(b: Booted, teamId: string, taskId: string): Promise<Json> {
  const res = await api(b, "GET", `/api/v1/teams/${teamId}/tasks`);
  assert.equal(res.status, 200);
  const task = (res.json.tasks as Json[]).find((t) => t.id === taskId);
  assert.ok(task, "任务应存在");
  return task;
}

async function eventTypes(b: Booted, teamId: string): Promise<string[]> {
  const res = await api(b, "GET", `/api/v1/teams/${teamId}/events?limit=1000`);
  assert.equal(res.status, 200);
  const list: Json[] = Array.isArray(res.json) ? res.json : (res.json.events as Json[]);
  return list.map((e) => String(e.type));
}

function countOf(types: string[], type: string): number {
  return types.filter((t) => t === type).length;
}

async function waitTurnDone(b: Booted, sessionId: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    const turn = b.app.store.latestTurn(sessionId);
    if (turn !== undefined && turn.status !== "running") return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("轮次迟迟未结束");
}

describe("M4-BE-03b worker 自动派单 / 重派交接", () => {
  it("1. 自动派单并执行：assignee/dispatch 摘要/running/attempt/succeeded/事件", { timeout: 60_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeamWithProfiles(b);
      const created = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "自动任务一", description: "请完成并总结", auto_dispatch: true, priority: 50 },
      });
      assert.equal(created.status, 201);
      const taskId = created.json.task.id as string;
      assert.equal(created.json.task.auto_dispatch, true);
      assert.equal(created.json.task.assignee_member_id, null);

      await b.app.worker.tick();

      const afterAssign = await getTask(b, f.teamId, taskId);
      const winner = expectedWinner("balanced") === "high" ? f.highId : f.lowId;
      assert.equal(afterAssign.assignee_member_id, winner);
      assert.equal(afterAssign.status, "running");
      assert.ok(afterAssign.dispatch, "dispatch 摘要应非空");
      assert.equal(afterAssign.dispatch.strategy, "balanced");
      assert.equal(afterAssign.dispatch.member_id, winner);
      assert.equal(typeof afterAssign.dispatch.score, "number");
      assert.ok(
        typeof afterAssign.dispatch.reason_summary === "string" &&
          afterAssign.dispatch.reason_summary.length > 0,
      );

      const attempts = await api(b, "GET", `/api/v1/teams/${f.teamId}/tasks/${taskId}/attempts`);
      assert.equal(attempts.status, 200);
      assert.equal((attempts.json.attempts as Json[]).length, 1);

      const sessionId = winner === f.highId ? f.highSession : f.lowSession;
      await waitTurnDone(b, sessionId);
      await b.app.worker.tick();

      const done = await getTask(b, f.teamId, taskId);
      assert.equal(done.status, "succeeded");

      const types = await eventTypes(b, f.teamId);
      assert.ok(types.includes("dispatch.assigned"));
      assert.ok(types.includes("task.updated"));
    });
  });

  it("2. 无候选时阻塞且不刷屏：恢复成员后自动派单", { timeout: 60_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeamWithProfiles(b);
      for (const memberId of [f.leadId, f.highId, f.lowId]) {
        const paused = await api(b, "POST", `/api/v1/teams/${f.teamId}/members/${memberId}/pause`);
        assert.equal(paused.status, 200);
      }
      const created = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "自动任务二", description: "无人可派", auto_dispatch: true },
      });
      const taskId = created.json.task.id as string;

      await b.app.worker.tick();
      const blocked = await getTask(b, f.teamId, taskId);
      assert.equal(blocked.status, "ready");
      assert.equal(blocked.assignee_member_id, null);
      assert.ok(blocked.dispatch, "dispatch 摘要应非空");
      assert.ok(
        (blocked.dispatch.blockers as Json[]).some((x) => x.code === "member_unavailable"),
        "blockers 应含 member_unavailable",
      );
      const n = countOf(await eventTypes(b, f.teamId), "dispatch.blocked");
      assert.equal(n, 1);

      await b.app.worker.tick();
      const stillBlocked = await getTask(b, f.teamId, taskId);
      assert.equal(stillBlocked.status, "ready");
      assert.equal(countOf(await eventTypes(b, f.teamId), "dispatch.blocked"), n);

      for (const memberId of [f.leadId, f.highId, f.lowId]) {
        const resumed = await api(b, "POST", `/api/v1/teams/${f.teamId}/members/${memberId}/resume`);
        assert.equal(resumed.status, 200);
      }
      await b.app.worker.tick();
      const assigned = await getTask(b, f.teamId, taskId);
      assert.notEqual(assigned.assignee_member_id, null);
      assert.equal(assigned.status, "running");
      assert.ok((await eventTypes(b, f.teamId)).includes("dispatch.assigned"));
    });
  });

  it("3. 策略默认值：default_auto_dispatch 生效，显式 false 覆盖", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      const patched = await api(b, "PATCH", `/api/v1/teams/${f.teamId}/policy`, {
        body: { default_auto_dispatch: true },
      });
      assert.equal(patched.status, 200);

      const inherit = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "继承默认", description: "不传 auto_dispatch" },
      });
      assert.equal(inherit.status, 201);
      assert.equal(inherit.json.task.auto_dispatch, true);

      const explicit = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "显式关闭", description: "auto_dispatch=false", auto_dispatch: false },
      });
      assert.equal(explicit.status, 201);
      assert.equal(explicit.json.task.auto_dispatch, false);
    });
  });

  it("4. 手动重派：指定成员 + manual 摘要 + 事件", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      const created = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "手动重派", description: "先给甲", assignee_member_id: f.highId, auto_dispatch: false },
      });
      const taskId = created.json.task.id as string;

      const res = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks/${taskId}/reassign`, {
        body: { member_id: f.lowId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.task.assignee_member_id, f.lowId);
      assert.equal(res.json.task.auto_dispatch, false);
      assert.equal(res.json.task.dispatch.member_id, f.lowId);
      assert.ok(String(res.json.task.dispatch.reason_summary).includes("用户重派"));
      assert.equal(res.json.decision, null);

      const types = await eventTypes(b, f.teamId);
      assert.ok(types.includes("dispatch.reassigned"));
      assert.ok(types.includes("task.updated"));
    });
  });

  it("5. 自动重派：failed → ready + quality 策略；非法状态 409；幽灵 404", { timeout: 60_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeamWithProfiles(b);
      const created = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "自动重派", description: "失败后重派", assignee_member_id: f.lowId, auto_dispatch: false },
      });
      const taskId = created.json.task.id as string;
      const ts = new Date().toISOString();
      b.app.store.updateTeamTask(taskId, {
        status: "failed",
        assignee_member_id: f.lowId,
        ended_at: ts,
        auto_dispatch: 0,
      });

      const res = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks/${taskId}/reassign`, {
        body: { auto: true, strategy: "quality" },
      });
      assert.equal(res.status, 200);
      const winner = expectedWinner("quality") === "high" ? f.highId : f.lowId;
      assert.equal(res.json.task.status, "ready");
      assert.equal(res.json.task.assignee_member_id, winner);
      assert.equal(res.json.task.auto_dispatch, true);
      assert.equal(res.json.task.dispatch.strategy, "quality");
      assert.ok(res.json.decision, "decision 应非空");

      const types = await eventTypes(b, f.teamId);
      assert.ok(types.includes("task.status"));
      assert.ok(types.includes("dispatch.reassigned"));

      // cancelled 任务不可重派。
      const other = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "已取消", description: "终态" },
      });
      const otherId = other.json.task.id as string;
      const cancelled = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks/${otherId}/cancel`);
      assert.equal(cancelled.status, 200);
      const invalid = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks/${otherId}/reassign`, {
        body: { auto: true },
      });
      assert.equal(invalid.status, 409);
      assert.equal(codeOf(invalid.json), "NXC-DISPATCH-INVALID_STATE");

      const ghostTask = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks/ghost-task/reassign`, {
        body: { auto: true },
      });
      assert.equal(ghostTask.status, 404);
      assert.equal(codeOf(ghostTask.json), "NXC-TEAM-TASK_NOT_FOUND");

      const ghostMember = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks/${taskId}/reassign`, {
        body: { member_id: "ghost-member" },
      });
      assert.equal(ghostMember.status, 404);
      assert.equal(codeOf(ghostMember.json), "NXC-TEAM-MEMBER_NOT_FOUND");

      const noAuth = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks/${taskId}/reassign`, {
        body: { auto: true },
        token: null,
      });
      assert.equal(noAuth.status, 401);
    });
  });

  it("6. 重试交接提示词：含上次尝试摘要，同成员不谎称独立会话", { timeout: 60_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      const created = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "交接任务", description: "第二次尝试", assignee_member_id: f.highId, auto_dispatch: false },
      });
      const taskId = created.json.task.id as string;
      const past = new Date(Date.now() - 60_000).toISOString();
      b.app.store.insertTeamAttempt({
        id: "attempt-prev",
        task_id: taskId,
        member_id: f.highId,
        team_id: f.teamId,
        attempt_no: 1,
        status: "failed",
        session_id: f.highSession,
        turn_id: null,
        error_json: JSON.stringify({
          code: "NXC-HARNESS-EXEC_FAILED",
          message: "上次出错示例",
          hint: null,
        }),
        usage_json: null,
        result_text: null,
        created_at: past,
        started_at: past,
        ended_at: past,
      });

      await b.app.worker.tick();

      const member = b.app.store.getTeamMember(f.highId);
      assert.equal(member?.status, "running");
      const turn = b.app.store.latestTurn(f.highSession);
      assert.ok(turn, "应产生轮次");
      assert.ok(turn.user_text.includes("上次尝试"));
      assert.ok(turn.user_text.includes("上次出错示例"));
      assert.ok(turn.user_text.includes("你自己的原生会话续上"));
      assert.ok(!turn.user_text.includes("独立会话"));
    });
  });
});
