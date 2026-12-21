// M4-BE-04：预算服务（状态 / PATCH / 预留 / 结算 / 释放 / 软硬上限 / worker 集成 / 恢复清理）测试。
// 真实 HTTP + 临时 dataDir + mock 适配器；worker 关闭（手动 tick）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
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

interface Booted {
  app: AppHandle;
  base: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function boot(): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-m4-budget-"));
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
  jiaId: string;
  jiaSession: string;
}

/** lead + 成员甲，全部 mock 适配器。 */
async function makeTeam(b: Booted): Promise<Fixture> {
  const parent = await api(b, "POST", "/api/v1/sessions", {
    body: { harness: "mock", title: "parent" },
  });
  assert.equal(parent.status, 201);
  const created = await api(b, "POST", "/api/v1/teams", {
    body: {
      name: "预算队",
      parent_session_id: parent.json.session.id as string,
      lead: { name: "lead", harness_id: "mock", model: "m-lead" },
      members: [{ name: "甲", harness_id: "mock", model: "m-jia" }],
    },
  });
  assert.equal(created.status, 201);
  const members = created.json.members as Json[];
  const jiaId = members[1].id as string;
  const jiaRow = b.app.store.getTeamMember(jiaId);
  assert.ok(jiaRow, "成员甲应存在");
  // M4-BE-05：隔离层需要工作区路径；给每个成员会话一个临时空工作区（非 Git → copy 隔离）。
  const workspace = mkdtempSync(join(tmpdir(), "nexuscore-m4-budget-ws-"));
  roots.push(workspace);
  for (const member of members) {
    const row = b.app.store.getTeamMember(member.id as string);
    if (row !== undefined) b.app.store.updateSession(row.session_id, { workspace_path: workspace });
  }
  return {
    teamId: created.json.team.id as string,
    leadId: members[0].id as string,
    jiaId,
    jiaSession: jiaRow.session_id,
  };
}

async function getBudget(b: Booted, teamId: string): Promise<Json> {
  const res = await api(b, "GET", `/api/v1/teams/${teamId}/budget`);
  assert.equal(res.status, 200);
  return res.json.budget as Json;
}

async function getReservations(b: Booted, teamId: string, query = ""): Promise<Json[]> {
  const res = await api(b, "GET", `/api/v1/teams/${teamId}/budget/reservations${query}`);
  assert.equal(res.status, 200);
  return res.json.reservations as Json[];
}

async function patchBudget(b: Booted, teamId: string, body: unknown): Promise<{ status: number; json: Json }> {
  return api(b, "PATCH", `/api/v1/teams/${teamId}/budget`, { body });
}

async function getTask(b: Booted, teamId: string, taskId: string): Promise<Json> {
  const res = await api(b, "GET", `/api/v1/teams/${teamId}/tasks`);
  assert.equal(res.status, 200);
  const task = (res.json.tasks as Json[]).find((t) => t.id === taskId);
  assert.ok(task, "任务应存在");
  return task;
}

async function teamEvents(b: Booted, teamId: string): Promise<Json[]> {
  const res = await api(b, "GET", `/api/v1/teams/${teamId}/events?limit=1000`);
  assert.equal(res.status, 200);
  return res.json.events as Json[];
}

async function teamStatus(b: Booted, teamId: string): Promise<string> {
  const res = await api(b, "GET", `/api/v1/teams/${teamId}`);
  assert.equal(res.status, 200);
  return res.json.team.status as string;
}

async function waitTurnDone(b: Booted, sessionId: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    const turn = b.app.store.latestTurn(sessionId);
    if (turn !== undefined && turn.status !== "running") return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("轮次迟迟未结束");
}

describe("M4-BE-04 预算服务", () => {
  it("1. 默认预算状态：4 亿硬上限 / 80% 软上限 / 1000 万未知预留", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      const budget = await getBudget(b, f.teamId);
      assert.equal(budget.hard_cap_tokens, 400_000_000);
      assert.equal(budget.soft_cap_tokens, 320_000_000);
      assert.equal(budget.unknown_reserve_tokens, 1_000_000, "第七阶段：1000 万撞过 500 万使命预算，默认预留降到 100 万");
      assert.equal(budget.used_tokens, 0);
      assert.equal(budget.reserved_tokens, 0);
      assert.equal(budget.available_tokens, 400_000_000);
      assert.equal(budget.soft_limit_reached, false);
      assert.equal(budget.hard_limit_reached, false);
      assert.equal((budget.members as Json[]).length, 2);
      for (const member of budget.members as Json[]) {
        assert.equal(member.hard_cap_tokens, null);
        assert.equal(member.used_tokens, 0);
        assert.equal(member.reserved_tokens, 0);
      }
    });
  });

  it("2. PATCH 预算：改值 / 取消硬上限 / 成员上限 / 校验与 404", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);

      const patched = await patchBudget(b, f.teamId, {
        hard_cap_tokens: 1000,
        soft_cap_tokens: 500,
        unknown_reserve_tokens: 100,
        member_caps: { [f.jiaId]: 600 },
      });
      assert.equal(patched.status, 200);
      assert.equal(patched.json.budget.hard_cap_tokens, 1000);
      assert.equal(patched.json.budget.soft_cap_tokens, 500);
      assert.equal(patched.json.budget.unknown_reserve_tokens, 100);
      const jia = (patched.json.budget.members as Json[]).find((m) => m.member_id === f.jiaId);
      assert.equal(jia.hard_cap_tokens, 600);

      const noCap = await patchBudget(b, f.teamId, { hard_cap_tokens: null });
      assert.equal(noCap.status, 200);
      assert.equal(noCap.json.budget.hard_cap_tokens, null);
      assert.equal(noCap.json.budget.available_tokens, null);
      assert.equal(noCap.json.budget.soft_cap_tokens, 500);

      for (const bad of [{ hard_cap_tokens: 0 }, { unknown_reserve_tokens: -5 }, {}]) {
        const res = await patchBudget(b, f.teamId, bad);
        assert.equal(res.status, 400);
        assert.equal(codeOf(res.json), "NXC-VALIDATION-INVALID_REQUEST");
      }

      const ghostTeam = await patchBudget(b, "ghost-team", { hard_cap_tokens: 10 });
      assert.equal(ghostTeam.status, 404);
      assert.equal(codeOf(ghostTeam.json), "NXC-TEAM-NOT_FOUND");

      const ghostMember = await patchBudget(b, f.teamId, { member_caps: { "ghost-member": 10 } });
      assert.equal(ghostMember.status, 404);
      assert.equal(codeOf(ghostMember.json), "NXC-TEAM-MEMBER_NOT_FOUND");

      const badStatus = await api(b, "GET", `/api/v1/teams/${f.teamId}/budget/reservations?status=bogus`);
      assert.equal(badStatus.status, 400);
      assert.equal(codeOf(badStatus.json), "NXC-VALIDATION-INVALID_REQUEST");
      const badLimit = await api(b, "GET", `/api/v1/teams/${f.teamId}/budget/reservations?limit=0`);
      assert.equal(badLimit.status, 400);
      assert.equal(codeOf(badLimit.json), "NXC-VALIDATION-INVALID_REQUEST");
    });
  });

  it("3. 未知用量估算与预留：按 unknown_reserve_tokens 预留", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      const patched = await patchBudget(b, f.teamId, {
        hard_cap_tokens: 100_000_000,
        unknown_reserve_tokens: 1_000_000,
      });
      assert.equal(patched.status, 200);

      const res = b.app.budget.reserveForAttempt({
        teamId: f.teamId,
        memberId: f.jiaId,
        taskId: null,
        attemptId: null,
      });
      assert.equal(res.ok, true);
      if (!res.ok) return;
      assert.equal(res.reservation.reserved_tokens, 1_000_000);
      assert.equal(res.reservation.status, "reserved");

      const budget = await getBudget(b, f.teamId);
      assert.equal(budget.reserved_tokens, 1_000_000);
      assert.equal(budget.available_tokens, 99_000_000);

      const list = await getReservations(b, f.teamId);
      assert.equal(list.length, 1);
      assert.equal(list[0].status, "reserved");
    });
  });

  it("4. 硬上限拒绝：团队硬上限 / 成员硬上限", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      await patchBudget(b, f.teamId, {
        hard_cap_tokens: 500,
        soft_cap_tokens: 400,
        unknown_reserve_tokens: 1000,
      });

      const denied = b.app.budget.reserveForAttempt({
        teamId: f.teamId,
        memberId: f.jiaId,
        taskId: null,
        attemptId: null,
      });
      assert.equal(denied.ok, false);
      if (denied.ok) return;
      assert.ok(denied.message.includes("硬上限"), `消息应含「硬上限」：${denied.message}`);
      assert.equal((await getReservations(b, f.teamId)).length, 0);
      const budget = await getBudget(b, f.teamId);
      assert.equal(budget.hard_limit_reached, false);
      assert.equal(budget.reserved_tokens, 0);

      // 成员维度上限：团队不设硬上限，成员上限 100 < 预留 1000。
      await patchBudget(b, f.teamId, {
        hard_cap_tokens: null,
        member_caps: { [f.jiaId]: 100 },
      });
      const memberDenied = b.app.budget.reserveForAttempt({
        teamId: f.teamId,
        memberId: f.jiaId,
        taskId: null,
        attemptId: null,
      });
      assert.equal(memberDenied.ok, false);
      if (memberDenied.ok) return;
      assert.ok(memberDenied.message.includes("成员"), `消息应含「成员」：${memberDenied.message}`);
      assert.equal((await getReservations(b, f.teamId)).length, 0);
    });
  });

  it("5. 结算 / 释放语义：settled 计入已用，released 不计量，重复结算幂等", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      const now = new Date().toISOString();
      const row = (id: string, reserved: number) => ({
        id,
        team_id: f.teamId,
        member_id: f.jiaId,
        task_id: null,
        attempt_id: null,
        turn_id: null,
        reserved_tokens: reserved,
        settled_tokens: null,
        status: "reserved",
        created_at: now,
        updated_at: now,
      });
      b.app.store.insertBudgetReservation(row("res-a", 1000));
      b.app.store.insertBudgetReservation(row("res-b", 800));
      b.app.store.insertBudgetReservation(row("res-c", 500));

      b.app.budget.settleReservation("res-a", 300);
      b.app.budget.settleReservation("res-b", null); // 未知 usage：保守按预留额。
      b.app.budget.releaseReservation("res-c");
      b.app.budget.settleReservation("res-a", 999); // 已 settled：不再改变。

      const byId = new Map((await getReservations(b, f.teamId)).map((r) => [r.id as string, r]));
      assert.equal(byId.get("res-a")?.status, "settled");
      assert.equal(byId.get("res-a")?.settled_tokens, 300);
      assert.equal(byId.get("res-b")?.status, "settled");
      assert.equal(byId.get("res-b")?.settled_tokens, 800);
      assert.equal(byId.get("res-c")?.status, "released");
      assert.equal(byId.get("res-c")?.settled_tokens, 0);

      const budget = await getBudget(b, f.teamId);
      assert.equal(budget.used_tokens, 1100);
      assert.equal(budget.reserved_tokens, 0);
    });
  });

  it("6. Worker 端到端：预留 → 轮次 → 结算为实际 usage", { timeout: 60_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      await patchBudget(b, f.teamId, {
        hard_cap_tokens: 10_000_000,
        unknown_reserve_tokens: 1000,
      });
      const created = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "预算任务", description: "请完成并总结", assignee_member_id: f.jiaId },
      });
      assert.equal(created.status, 201);
      const taskId = created.json.task.id as string;

      await b.app.worker.tick();

      const reservedBudget = await getBudget(b, f.teamId);
      assert.equal(reservedBudget.reserved_tokens, 1000);
      const reservedList = await getReservations(b, f.teamId);
      assert.equal(reservedList.length, 1);
      assert.equal(reservedList[0].status, "reserved");
      assert.notEqual(reservedList[0].attempt_id, null);

      await waitTurnDone(b, f.jiaSession);
      await b.app.worker.tick();

      const done = await getTask(b, f.teamId, taskId);
      assert.equal(done.status, "succeeded");

      const attempts = await api(b, "GET", `/api/v1/teams/${f.teamId}/tasks/${taskId}/attempts`);
      assert.equal(attempts.status, 200);
      const attemptList = attempts.json.attempts as Json[];
      assert.equal(attemptList.length, 1);
      const totalTokens = attemptList[0].usage.total_tokens as number;
      assert.ok(typeof totalTokens === "number" && totalTokens > 0);

      const budget = await getBudget(b, f.teamId);
      assert.equal(budget.used_tokens, totalTokens);
      assert.equal(budget.reserved_tokens, 0);

      const settled = await getReservations(b, f.teamId);
      assert.equal(settled.length, 1);
      assert.equal(settled[0].status, "settled");
      assert.equal(settled[0].settled_tokens, totalTokens);

      const attemptRow = b.app.store.getTeamAttempt(attemptList[0].id as string);
      assert.ok(attemptRow?.reservation_id, "attempt 应记录 reservation_id");
    });
  });

  it("7. 硬上限触发暂停团队；追加预算后 resume 继续执行", { timeout: 60_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      await patchBudget(b, f.teamId, {
        hard_cap_tokens: 500,
        soft_cap_tokens: 400,
        unknown_reserve_tokens: 1000,
      });
      const created = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "超额任务", description: "请完成并总结", assignee_member_id: f.jiaId },
      });
      assert.equal(created.status, 201);
      const taskId = created.json.task.id as string;

      await b.app.worker.tick();

      const blocked = await getTask(b, f.teamId, taskId);
      assert.equal(blocked.status, "ready");
      assert.ok(
        (blocked.dispatch?.blockers as Json[]).some((x) => x.code === "budget_exceeded"),
        "blockers 应含 budget_exceeded",
      );
      assert.equal(await teamStatus(b, f.teamId), "paused");

      const attempts = await api(b, "GET", `/api/v1/teams/${f.teamId}/tasks/${taskId}/attempts`);
      assert.equal((attempts.json.attempts as Json[]).length, 0);

      const events = await teamEvents(b, f.teamId);
      assert.ok(
        events.some((e) => e.type === "team.budget" && (e.data as Json).reason === "hard_limit"),
        "事件应含 team.budget(hard_limit)",
      );
      assert.ok(events.some((e) => e.type === "team.paused"), "事件应含 team.paused");

      const raised = await patchBudget(b, f.teamId, { hard_cap_tokens: 10_000_000 });
      assert.equal(raised.status, 200);
      const resumed = await api(b, "POST", `/api/v1/teams/${f.teamId}/resume`);
      assert.equal(resumed.status, 200);

      await b.app.worker.tick();
      const running = await getTask(b, f.teamId, taskId);
      assert.equal(running.status, "running");
      await waitTurnDone(b, f.jiaSession);
      await b.app.worker.tick();
      const done = await getTask(b, f.teamId, taskId);
      assert.equal(done.status, "succeeded");
    });
  });

  it("8. 软上限事件：跨越软上限时发 team.budget(soft_limit) 且不重复", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      await patchBudget(b, f.teamId, {
        hard_cap_tokens: 10_000,
        soft_cap_tokens: 500,
        unknown_reserve_tokens: 1000,
      });

      const first = b.app.budget.reserveForAttempt({
        teamId: f.teamId,
        memberId: f.jiaId,
        taskId: null,
        attemptId: null,
      });
      assert.equal(first.ok, true);
      if (!first.ok) return;
      assert.equal(first.softLimitCrossed, true);

      const events = await teamEvents(b, f.teamId);
      assert.ok(
        events.some((e) => e.type === "team.budget" && (e.data as Json).reason === "soft_limit"),
        "事件应含 team.budget(soft_limit)",
      );

      const second = b.app.budget.reserveForAttempt({
        teamId: f.teamId,
        memberId: f.jiaId,
        taskId: null,
        attemptId: null,
      });
      assert.equal(second.ok, true);
      if (!second.ok) return;
      assert.equal(second.softLimitCrossed, false);
    });
  });

  it("9. 恢复清理：attempt 终态结算、其余释放", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      const created = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "恢复任务", description: "用于 recoverAll", assignee_member_id: f.jiaId },
      });
      assert.equal(created.status, 201);
      const taskId = created.json.task.id as string;
      const now = new Date().toISOString();
      b.app.store.insertTeamAttempt({
        id: "attempt-recover",
        task_id: taskId,
        member_id: f.jiaId,
        team_id: f.teamId,
        attempt_no: 1,
        status: "succeeded",
        session_id: f.jiaSession,
        turn_id: null,
        error_json: null,
        usage_json: JSON.stringify({ total_tokens: 700 }),
        result_text: null,
        created_at: now,
        started_at: now,
        ended_at: now,
      });
      const row = (id: string, attemptId: string | null) => ({
        id,
        team_id: f.teamId,
        member_id: f.jiaId,
        task_id: taskId,
        attempt_id: attemptId,
        turn_id: null,
        reserved_tokens: 1000,
        settled_tokens: null,
        status: "reserved",
        created_at: now,
        updated_at: now,
      });
      b.app.store.insertBudgetReservation(row("rec-a", "attempt-recover"));
      b.app.store.insertBudgetReservation(row("rec-b", null));

      b.app.budget.recoverAll();

      const byId = new Map((await getReservations(b, f.teamId)).map((r) => [r.id as string, r]));
      assert.equal(byId.get("rec-a")?.status, "settled");
      assert.equal(byId.get("rec-a")?.settled_tokens, 700);
      assert.equal(byId.get("rec-b")?.status, "released");
    });
  });

  it("10. 鉴权与 404：不带 Bearer 401；未知团队 404", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeam(b);
      const noAuth = await api(b, "GET", `/api/v1/teams/${f.teamId}/budget`, { token: null });
      assert.equal(noAuth.status, 401);
      const ghost = await api(b, "GET", "/api/v1/teams/ghost-team/budget");
      assert.equal(ghost.status, 404);
      assert.equal(codeOf(ghost.json), "NXC-TEAM-NOT_FOUND");
    });
  });
});
