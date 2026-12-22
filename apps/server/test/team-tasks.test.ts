// TeamService 任务板（04b）测试：createTask / updateTask / cancelTask。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES, type TeamEvent } from "@nexuscore/contracts";
import { defaultAdapters } from "../src/adapters/index.js";
import { Store } from "../src/db.js";
import { HttpError } from "../src/errors.js";
import { AdapterRegistry } from "../src/registry.js";
import { SessionRuntime } from "../src/runtime.js";
import { TeamService } from "../src/teams/service.js";

const roots: string[] = [];

after(() => {
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录被占用时不让清理拖垮整组。
    }
  }
});

interface Boot {
  dir: string;
  store: Store;
  runtime: SessionRuntime;
  service: TeamService;
  events: TeamEvent[];
}

function boot(now?: () => string): Boot {
  const dir = mkdtempSync(join(tmpdir(), "team-tasks-"));
  roots.push(dir);
  const store = new Store(dir);
  const registry = new AdapterRegistry();
  for (const adapter of defaultAdapters(dir)) {
    registry.register(adapter);
  }
  const runtime = new SessionRuntime(store, registry);
  const service = new TeamService({ store, dataDir: dir, runtime, ...(now === undefined ? {} : { now }) });
  const events: TeamEvent[] = [];
  service.subscribe((event) => {
    events.push(event);
  });
  return { dir, store, runtime, service, events };
}

async function makeTeam(b: Boot): Promise<{ teamId: string; memberIds: string[]; sessionIds: string[] }> {
  const parent = await b.runtime.createSession({ harness: "mock", title: "parent" });
  const created = await b.service.createTeam({
    name: "攻坚队",
    parent_session_id: parent.id,
    lead: { name: "lead", harness_id: "mock" },
    members: [
      { name: "甲", harness_id: "mock" },
      { name: "乙", harness_id: "mock" },
    ],
  });
  return {
    teamId: created.team.id,
    memberIds: created.members.map((m) => m.id),
    sessionIds: created.members.map((m) => m.session_id),
  };
}

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof HttpError, `期望 HttpError，实际 ${String(err)}`);
    assert.equal(err.code, code);
    return true;
  });
}

async function expectCodeAsync(fn: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(fn, (err: unknown) => {
    assert.ok(err instanceof HttpError, `期望 HttpError，实际 ${String(err)}`);
    assert.equal(err.code, code);
    return true;
  });
}

function lastEventOf(events: TeamEvent[], type: string): TeamEvent {
  const found = [...events].reverse().find((e) => e.type === type);
  assert.ok(found !== undefined, `期望存在事件 ${type}`);
  return found;
}

describe("TeamService 任务板（04b）", () => {
  it("createTask 默认值与事件", async () => {
    const b = boot();
    const { teamId } = await makeTeam(b);

    const task = b.service.createTask(teamId, { title: "T1", description: "做第一件事" });
    assert.equal(task.team_id, teamId);
    assert.equal(task.status, "ready");
    assert.equal(task.priority, 50);
    assert.equal(task.max_attempts, 3);
    assert.equal(task.attempt_count, 0);
    assert.equal(task.acceptance, null);
    assert.equal(task.assignee_member_id, null);
    assert.deepEqual(task.depends_on, []);
    assert.equal(task.writable_scope, null);
    assert.deepEqual(task.artifacts, []);
    assert.equal(task.result_summary, null);
    assert.equal(task.created_by_member_id, null);
    assert.equal(task.started_at, null);
    assert.equal(task.ended_at, null);

    const created = lastEventOf(b.events, "task.created");
    assert.equal((created.data as { task: { id: string } }).task.id, task.id);

    const detail = b.service.getTeamDetail(teamId);
    assert.equal(detail.tasks.length, 1);
    assert.equal(detail.tasks[0]?.id, task.id);
    assert.deepEqual(b.service.listTasks(teamId), detail.tasks);

    const row = b.store.getTeamTask(task.id);
    assert.equal(row?.status, "ready");
  });

  it("createTask 依赖决定初始状态", async () => {
    const b = boot();
    const { teamId } = await makeTeam(b);

    const t1 = b.service.createTask(teamId, { title: "T1", description: "d" });
    assert.equal(t1.status, "ready");

    const t2 = b.service.createTask(teamId, { title: "T2", description: "d", depends_on: [t1.id] });
    assert.equal(t2.status, "blocked");

    const t3 = b.service.createTask(teamId, {
      title: "T3",
      description: "d",
      depends_on: [t1.id, t2.id],
    });
    assert.equal(t3.status, "blocked");

    b.store.updateTeamTask(t1.id, { status: "succeeded" });
    const t4 = b.service.createTask(teamId, { title: "T4", description: "d", depends_on: [t1.id] });
    assert.equal(t4.status, "ready");
  });

  it("createTask 校验：幽灵依赖 / 幽灵成员 / 归档团队 / 幽灵团队", async () => {
    const b = boot();
    const { teamId } = await makeTeam(b);

    expectCode(
      () => b.service.createTask(teamId, { title: "X", description: "d", depends_on: ["ghost"] }),
      ERROR_CODES.TEAM_INVALID_TASK,
    );
    expectCode(
      () => b.service.createTask(teamId, { title: "X", description: "d", assignee_member_id: "ghost" }),
      ERROR_CODES.TEAM_MEMBER_NOT_FOUND,
    );
    expectCode(() => b.service.createTask("ghost-team", { title: "X", description: "d" }), ERROR_CODES.TEAM_NOT_FOUND);

    b.store.updateTeam(teamId, { status: "archived" });
    expectCode(
      () => b.service.createTask(teamId, { title: "X", description: "d" }),
      ERROR_CODES.TEAM_INVALID_STATE,
    );
  });

  it("createTask 规整：优先级 / 可写范围 / 产物", async () => {
    const b = boot();
    const { teamId, memberIds } = await makeTeam(b);

    const task = b.service.createTask(teamId, {
      title: "T",
      description: "d",
      assignee_member_id: memberIds[1] ?? null,
      priority: 80,
      max_attempts: 5,
      writable_scope: ["src/a", " src/a "],
      artifacts: [{ kind: "file", ref: " dist/x ", label: " 产物 " }],
    });
    assert.equal(task.priority, 80);
    assert.equal(task.max_attempts, 5);
    assert.equal(task.assignee_member_id, memberIds[1]);
    assert.deepEqual(task.writable_scope, ["src/a"]);
    assert.deepEqual(task.artifacts, [{ kind: "file", ref: "dist/x", label: "产物" }]);
  });

  it("updateTask 依赖成环被拒，解除依赖后变 ready", async () => {
    const b = boot();
    const { teamId } = await makeTeam(b);

    const t1 = b.service.createTask(teamId, { title: "T1", description: "d" });
    const t2 = b.service.createTask(teamId, { title: "T2", description: "d", depends_on: [t1.id] });
    assert.equal(t2.status, "blocked");

    expectCode(
      () => b.service.updateTask(teamId, t1.id, { depends_on: [t2.id] }),
      ERROR_CODES.TEAM_INVALID_TASK,
    );
    assert.deepEqual(b.service.listTasks(teamId).find((t) => t.id === t1.id)?.depends_on, []);

    const updated = b.service.updateTask(teamId, t2.id, { depends_on: [] });
    assert.equal(updated.status, "ready");
    const statusEvent = lastEventOf(b.events, "task.status");
    assert.equal((statusEvent.data as { from: string }).from, "blocked");
    assert.equal((statusEvent.data as { to: string }).to, "ready");

    const t1After = b.service.updateTask(teamId, t1.id, { depends_on: [t2.id] });
    assert.deepEqual(t1After.depends_on, [t2.id]);
  });

  it("updateTask 改字段（含清空）与成员校验", async () => {
    // 可控时钟：断言 updated_at 推进不能靠真实时钟——创建和更新落在同一毫秒时
    // （快慢机器都可能，D17 限单核复跑就撞到过）ISO 时间戳一模一样。
    let clock = "2026-03-01T00:00:00.000Z";
    const b = boot(() => clock);
    const { teamId, memberIds } = await makeTeam(b);
    const task = b.service.createTask(teamId, { title: "T", description: "d" });
    const before = b.store.getTeamTask(task.id);
    assert.ok(before !== undefined);
    clock = "2026-03-01T00:00:01.000Z";

    const updated = b.service.updateTask(teamId, task.id, {
      title: "新标题",
      description: "新描述",
      acceptance: "验收标准",
      priority: 90,
      max_attempts: 7,
      assignee_member_id: memberIds[2] ?? null,
      writable_scope: [" src/b ", "src/b"],
    });
    assert.equal(updated.title, "新标题");
    assert.equal(updated.description, "新描述");
    assert.equal(updated.acceptance, "验收标准");
    assert.equal(updated.priority, 90);
    assert.equal(updated.max_attempts, 7);
    assert.equal(updated.assignee_member_id, memberIds[2]);
    assert.deepEqual(updated.writable_scope, ["src/b"]);
    assert.equal(updated.updated_at, "2026-03-01T00:00:01.000Z");
    assert.notEqual(updated.updated_at, before.updated_at);

    const row = b.store.getTeamTask(task.id);
    assert.equal(row?.title, "新标题");
    assert.equal(row?.priority, 90);
    assert.equal(row?.writable_scope_json, JSON.stringify(["src/b"]));
    lastEventOf(b.events, "task.updated");

    const cleared = b.service.updateTask(teamId, task.id, {
      assignee_member_id: null,
      writable_scope: null,
      acceptance: null,
    });
    assert.equal(cleared.assignee_member_id, null);
    assert.equal(cleared.writable_scope, null);
    assert.equal(cleared.acceptance, null);

    expectCode(
      () => b.service.updateTask(teamId, task.id, { assignee_member_id: "ghost" }),
      ERROR_CODES.TEAM_MEMBER_NOT_FOUND,
    );
  });

  it("updateTask 重算状态", async () => {
    const b = boot();
    const { teamId } = await makeTeam(b);
    const t1 = b.service.createTask(teamId, { title: "T1", description: "d" });
    const t2 = b.service.createTask(teamId, { title: "T2", description: "d", depends_on: [t1.id] });
    assert.equal(t2.status, "blocked");

    assert.equal(b.service.updateTask(teamId, t2.id, { depends_on: [] }).status, "ready");
    assert.equal(b.service.updateTask(teamId, t2.id, { depends_on: [t1.id] }).status, "blocked");

    b.store.updateTeamTask(t1.id, { status: "succeeded" });
    const ready = b.service.updateTask(teamId, t2.id, { depends_on: [t1.id] });
    assert.equal(ready.status, "ready");
    const statusEvent = lastEventOf(b.events, "task.status");
    assert.equal((statusEvent.data as { from: string }).from, "blocked");
    assert.equal((statusEvent.data as { to: string }).to, "ready");
  });

  it("updateTask 负向：终态 / 跨团队 / 幽灵任务 / 幽灵团队", async () => {
    const b = boot();
    const { teamId } = await makeTeam(b);
    const other = await makeTeam(b);

    const succeeded = b.service.createTask(teamId, { title: "S", description: "d" });
    b.store.updateTeamTask(succeeded.id, { status: "succeeded" });
    expectCode(
      () => b.service.updateTask(teamId, succeeded.id, { title: "x" }),
      ERROR_CODES.TEAM_INVALID_STATE,
    );

    const cancelled = b.service.createTask(teamId, { title: "C", description: "d" });
    b.store.updateTeamTask(cancelled.id, { status: "cancelled" });
    expectCode(
      () => b.service.updateTask(teamId, cancelled.id, { title: "x" }),
      ERROR_CODES.TEAM_INVALID_STATE,
    );

    const foreign = b.service.createTask(other.teamId, { title: "F", description: "d" });
    expectCode(() => b.service.updateTask(teamId, foreign.id, { title: "x" }), ERROR_CODES.TEAM_TASK_NOT_FOUND);
    expectCode(() => b.service.updateTask(teamId, "ghost-task", { title: "x" }), ERROR_CODES.TEAM_TASK_NOT_FOUND);
    expectCode(() => b.service.updateTask("ghost-team", succeeded.id, { title: "x" }), ERROR_CODES.TEAM_NOT_FOUND);
  });

  it("cancelTask 基本流程与重复取消", async () => {
    const b = boot();
    const { teamId } = await makeTeam(b);
    const task = b.service.createTask(teamId, { title: "T", description: "d" });

    const cancelled = await b.service.cancelTask(teamId, task.id);
    assert.equal(cancelled.status, "cancelled");
    assert.notEqual(cancelled.ended_at, null);
    const statusEvent = lastEventOf(b.events, "task.status");
    assert.equal((statusEvent.data as { from: string }).from, "ready");
    assert.equal((statusEvent.data as { to: string }).to, "cancelled");

    await expectCodeAsync(() => b.service.cancelTask(teamId, task.id), ERROR_CODES.TEAM_INVALID_STATE);
    await expectCodeAsync(() => b.service.cancelTask(teamId, "ghost-task"), ERROR_CODES.TEAM_TASK_NOT_FOUND);
    await expectCodeAsync(() => b.service.cancelTask("ghost-team", task.id), ERROR_CODES.TEAM_NOT_FOUND);
  });

  it("cancelTask 取消活动尝试，保留历史成功尝试", async () => {
    const b = boot();
    const { teamId, memberIds, sessionIds } = await makeTeam(b);
    const task = b.service.createTask(teamId, { title: "T", description: "d" });
    const memberId = memberIds[1] ?? "";
    const sessionId = sessionIds[1] ?? "";
    const now = new Date().toISOString();

    b.store.insertTeamAttempt({
      id: "attempt-running",
      task_id: task.id,
      member_id: memberId,
      team_id: teamId,
      attempt_no: 1,
      status: "running",
      session_id: sessionId,
      turn_id: null,
      error_json: null,
      usage_json: null,
      result_text: null,
      created_at: now,
      started_at: now,
      ended_at: null,
    });
    b.store.insertTeamAttempt({
      id: "attempt-queued",
      task_id: task.id,
      member_id: memberId,
      team_id: teamId,
      attempt_no: 2,
      status: "queued",
      session_id: sessionId,
      turn_id: null,
      error_json: null,
      usage_json: null,
      result_text: null,
      created_at: now,
      started_at: null,
      ended_at: null,
    });
    b.store.insertTeamAttempt({
      id: "attempt-succeeded",
      task_id: task.id,
      member_id: memberId,
      team_id: teamId,
      attempt_no: 3,
      status: "succeeded",
      session_id: sessionId,
      turn_id: null,
      error_json: null,
      usage_json: null,
      result_text: "ok",
      created_at: now,
      started_at: now,
      ended_at: now,
    });

    const cancelled = await b.service.cancelTask(teamId, task.id);
    assert.equal(cancelled.status, "cancelled");

    const running = b.store.getTeamAttempt("attempt-running");
    assert.equal(running?.status, "cancelled");
    assert.notEqual(running?.ended_at, null);
    const queued = b.store.getTeamAttempt("attempt-queued");
    assert.equal(queued?.status, "cancelled");
    assert.notEqual(queued?.ended_at, null);
    const succeeded = b.store.getTeamAttempt("attempt-succeeded");
    assert.equal(succeeded?.status, "succeeded");
    assert.equal(succeeded?.ended_at, now);

    const attemptEvents = b.events.filter((e) => e.type === "attempt.status");
    assert.equal(attemptEvents.length, 2);
    for (const event of attemptEvents) {
      assert.equal((event.data as { status: string }).status, "cancelled");
      assert.equal((event.data as { task_id: string }).task_id, task.id);
    }
    assert.ok(b.events.some((e) => e.type === "task.status"));
  });
});
