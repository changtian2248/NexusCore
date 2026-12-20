// TeamWorker（05）测试：投递 → 轮次 → attempt → 重试/超时 → 恢复 → 自动回复防环。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ADAPTER_PROTOCOL_VERSION, ERROR_CODES, type TeamEvent } from "@nexuscore/contracts";
import { defaultAdapters } from "../src/adapters/index.js";
import { Store, type TeamAttemptRow } from "../src/db.js";
import { HttpError } from "../src/errors.js";
import { AdapterRegistry } from "../src/registry.js";
import { SessionRuntime } from "../src/runtime.js";
import { mailboxDir, quarantineDir } from "../src/teams/mailbox.js";
import { TeamService } from "../src/teams/service.js";
import { TeamWorker, type TeamWorkerOptions, type TeamWorkerRuntime } from "../src/teams/worker.js";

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Boot {
  dir: string;
  store: Store;
  runtime: SessionRuntime;
  service: TeamService;
  worker: TeamWorker;
  teamId: string;
  leadId: string;
  jiaId: string;
  yiId: string;
  jiaSession: string;
  yiSession: string;
  leadSession: string;
  close: () => void;
}

async function bootWorker(overrides: Partial<TeamWorkerOptions> = {}): Promise<Boot> {
  const dir = mkdtempSync(join(tmpdir(), "team-worker-"));
  roots.push(dir);
  const store = new Store(dir);
  const registry = new AdapterRegistry();
  for (const adapter of defaultAdapters(dir)) registry.register(adapter);
  const runtime = new SessionRuntime(store, registry);
  const service = new TeamService({ store, dataDir: dir, runtime });
  const worker = new TeamWorker({
    store,
    dataDir: dir,
    runtime,
    service,
    backoffBaseMs: 0,
    ...overrides,
  });
  const parent = await runtime.createSession({ harness: "mock", title: "parent" });
  const created = await service.createTeam({
    name: "攻坚队",
    parent_session_id: parent.id,
    lead: { name: "lead", harness_id: "mock" },
    members: [
      { name: "甲", harness_id: "mock" },
      { name: "乙", harness_id: "mock" },
    ],
  });
  const lead = created.members[0]!;
  const jia = created.members[1]!;
  const yi = created.members[2]!;
  return {
    dir,
    store,
    runtime,
    service,
    worker,
    teamId: created.team.id,
    leadId: lead.id,
    jiaId: jia.id,
    yiId: yi.id,
    jiaSession: jia.session_id,
    yiSession: yi.session_id,
    leadSession: lead.session_id,
    close: () => {
      try {
        store.close();
      } catch {
        // 已关闭时忽略。
      }
    },
  };
}

async function waitTurnDone(store: Store, sessionId: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const turn = store.latestTurn(sessionId);
    if (turn !== undefined && turn.status !== "running") return;
    if (Date.now() > deadline) throw new Error("等待轮次结束超时");
    await sleep(20);
  }
}

function eventsOf(store: Store, teamId: string): TeamEvent[] {
  return store.listTeamEvents(teamId, 0, 1000).map((row) => {
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(row.data_json) as Record<string, unknown>;
    } catch {
      // 忽略坏 JSON。
    }
    return { seq: row.seq, team_id: row.team_id, ts: row.ts, type: row.type, data } as TeamEvent;
  });
}

function memberStatus(store: Store, memberId: string): string {
  const row = store.getTeamMember(memberId);
  return row === undefined ? "<missing>" : row.status;
}

describe("TeamWorker 05", () => {
  it("1 广播 → 成员轮次 → 自动回复 → lead 收到", async () => {
    const boot = await bootWorker();
    const { store, service, worker, teamId } = boot;
    try {
      service.sendMessage(teamId, { from_member_id: boot.leadId, kind: "broadcast", body: "开工" });
      await worker.tick();

      assert.equal(memberStatus(store, boot.jiaId), "running");
      assert.equal(memberStatus(store, boot.yiId), "running");
      for (const memberId of [boot.jiaId, boot.yiId]) {
        const rows = store.listTeamDeliveries(teamId, { recipientMemberId: memberId });
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.status, "delivered");
        assert.ok(rows[0]!.delivered_at !== null);
        assert.ok(rows[0]!.delivered_turn_id !== null);
      }
      const types = eventsOf(store, teamId).map((e) => e.type);
      assert.ok(types.includes("delivery.updated"));
      assert.ok(types.includes("member.status"));

      await waitTurnDone(store, boot.jiaSession);
      await waitTurnDone(store, boot.yiSession);
      await worker.tick();

      assert.equal(memberStatus(store, boot.jiaId), "idle");
      assert.equal(memberStatus(store, boot.yiId), "idle");
      const replies = store.listTeamMessages(teamId).filter((m) => m.auto_reply === 1);
      assert.equal(replies.length, 2);
      assert.deepEqual(
        replies.map((m) => m.from_member_id).sort(),
        [boot.jiaId, boot.yiId].sort(),
      );
      for (const reply of replies) assert.equal(reply.to_member_id, boot.leadId);
      const leadInbox = store.listTeamDeliveries(teamId, { recipientMemberId: boot.leadId });
      assert.equal(leadInbox.length, 2);
      assert.ok(leadInbox.every((d) => d.status === "pending"));
      assert.deepEqual(leadInbox.map((d) => d.seq), [1, 2]);

      await worker.tick();
      assert.equal(memberStatus(store, boot.leadId), "running");
      const delivered = store.listTeamDeliveries(teamId, { recipientMemberId: boot.leadId });
      assert.ok(delivered.every((d) => d.status === "delivered"));
      const leadTurn = store.latestTurn(boot.leadSession);
      assert.ok(leadTurn !== undefined);
      assert.ok(leadTurn!.user_text.includes("开工"));

      await waitTurnDone(store, boot.leadSession);
      const before = store.listTeamMessages(teamId).length;
      await worker.tick();
      assert.equal(memberStatus(store, boot.leadId), "idle");
      assert.equal(store.listTeamMessages(teamId).length, before);
    } finally {
      boot.close();
    }
  });

  it("2 防环：自动回复不再触发自动回复", async () => {
    const boot = await bootWorker();
    const { store, service, worker, teamId } = boot;
    try {
      service.sendMessage(teamId, {
        from_member_id: boot.jiaId,
        kind: "dm",
        to_member_id: boot.yiId,
        body: "帮我看一下",
      });
      await worker.tick();
      assert.equal(memberStatus(store, boot.yiId), "running");
      await waitTurnDone(store, boot.yiSession);
      await worker.tick();

      const replies = store.listTeamMessages(teamId).filter((m) => m.auto_reply === 1);
      assert.equal(replies.length, 1);
      assert.equal(replies[0]!.from_member_id, boot.yiId);
      assert.equal(replies[0]!.to_member_id, boot.jiaId);

      await worker.tick();
      assert.equal(memberStatus(store, boot.jiaId), "running");
      await waitTurnDone(store, boot.jiaSession);
      const before = store.listTeamMessages(teamId).length;
      await worker.tick();
      assert.equal(memberStatus(store, boot.jiaId), "idle");
      assert.equal(store.listTeamMessages(teamId).length, before);
    } finally {
      boot.close();
    }
  });

  it("3 限额：自动回复被上限挡住并发 team.limit", async () => {
    const boot = await bootWorker();
    const { store, service, worker, teamId } = boot;
    try {
      store.updateTeam(teamId, { max_messages: 1 });
      service.sendMessage(teamId, {
        from_member_id: boot.leadId,
        kind: "dm",
        to_member_id: boot.jiaId,
        body: "只有一条额度",
      });
      await worker.tick();
      assert.equal(memberStatus(store, boot.jiaId), "running");
      await waitTurnDone(store, boot.jiaSession);
      await worker.tick();

      assert.equal(store.listTeamMessages(teamId).length, 1);
      assert.equal(memberStatus(store, boot.jiaId), "idle");
      const limits = eventsOf(store, teamId).filter((e) => e.type === "team.limit");
      assert.equal(limits.length, 1);
      assert.equal(limits[0]!.data.reason, "max_messages");
      assert.equal(limits[0]!.data.member_id, boot.jiaId);
    } finally {
      boot.close();
    }
  });

  it("4 未指派任务不启动 / 指派任务完整走完", async () => {
    const boot = await bootWorker();
    const { store, service, worker, teamId } = boot;
    try {
      service.createTask(teamId, { title: "任务A", description: "没人做" });
      await worker.tick();
      assert.equal(store.listTeamAttemptsByStatus(teamId, ["starting", "running"]).length, 0);

      const taskB = service.createTask(teamId, {
        title: "任务B",
        description: "请处理",
        assignee_member_id: boot.jiaId,
      });
      await worker.tick();
      const attempts = store.listTeamAttempts(taskB.id);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0]!.attempt_no, 1);
      assert.equal(attempts[0]!.status, "running");
      assert.ok(attempts[0]!.turn_id !== null);
      const running = store.getTeamTask(taskB.id)!;
      assert.equal(running.status, "running");
      assert.equal(running.attempt_count, 1);
      assert.equal(memberStatus(store, boot.jiaId), "running");

      await waitTurnDone(store, boot.jiaSession);
      await worker.tick();
      const done = store.listTeamAttempts(taskB.id)[0]!;
      assert.equal(done.status, "succeeded");
      const finalTask = store.getTeamTask(taskB.id)!;
      assert.equal(finalTask.status, "succeeded");
      assert.ok(finalTask.result_summary !== null && finalTask.result_summary.length > 0);
      assert.ok(finalTask.ended_at !== null);
      assert.equal(memberStatus(store, boot.jiaId), "idle");

      const events = eventsOf(store, teamId);
      assert.ok(events.some((e) => e.type === "attempt.created"));
      assert.ok(events.some((e) => e.type === "attempt.status"));
      const taskEvents = events.filter((e) => e.type === "task.status");
      assert.ok(taskEvents.some((e) => e.data.to === "running"));
      assert.ok(taskEvents.some((e) => e.data.to === "succeeded"));
    } finally {
      boot.close();
    }
  });

  it("5 失败重试 + 退避", async () => {
    let current = Date.now();
    const boot = await bootWorker({
      backoffBaseMs: 1000,
      now: () => new Date(current).toISOString(),
    });
    const { store, service, worker, teamId } = boot;
    try {
      const task = service.createTask(teamId, {
        title: "会失败",
        description: "请处理 [fail]",
        assignee_member_id: boot.jiaId,
        max_attempts: 3,
      });
      await worker.tick();
      assert.equal(store.listTeamAttempts(task.id).length, 1);

      await waitTurnDone(store, boot.jiaSession);
      await worker.tick();
      const first = store.listTeamAttempts(task.id)[0]!;
      assert.equal(first.status, "failed");
      const error = JSON.parse(first.error_json ?? "{}") as { code?: string };
      assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
      const after = store.getTeamTask(task.id)!;
      assert.equal(after.status, "ready");
      assert.equal(after.attempt_count, 1);

      await worker.tick();
      assert.equal(store.listTeamAttempts(task.id).length, 1);

      current += 2000;
      await worker.tick();
      const all = store.listTeamAttempts(task.id);
      assert.equal(all.length, 2);
      assert.equal(all[1]!.attempt_no, 2);
    } finally {
      boot.close();
    }
  });

  it("6 重试用尽 → 任务 failed", async () => {
    const boot = await bootWorker();
    const { store, service, worker, teamId } = boot;
    try {
      const task = service.createTask(teamId, {
        title: "一直失败",
        description: "请处理 [fail]",
        assignee_member_id: boot.jiaId,
        max_attempts: 2,
      });
      await worker.tick();
      await waitTurnDone(store, boot.jiaSession);
      await worker.tick();
      await worker.tick();
      await waitTurnDone(store, boot.jiaSession);
      await worker.tick();

      const finalTask = store.getTeamTask(task.id)!;
      assert.equal(finalTask.status, "failed");
      assert.equal(finalTask.attempt_count, 2);
      const attempts = store.listTeamAttempts(task.id);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[1]!.status, "failed");

      await worker.tick();
      assert.equal(store.listTeamAttempts(task.id).length, 2);
    } finally {
      boot.close();
    }
  });

  it("7 不可重试错误 → 任务与成员 failed", async () => {
    const boot = await bootWorker();
    const { store, service, teamId } = boot;
    const real = boot.runtime;
    const wrapped: TeamWorkerRuntime = {
      listHarnesses: () => real.listHarnesses(),
      getSession: (id) => real.getSession(id),
      createSession: (input) => real.createSession(input),
      patchSession: (id, patch) => real.patchSession(id, patch),
      cancel: (id) => real.cancel(id),
      postMessage: async (id, text) => {
        if (id === boot.jiaSession) {
          throw new HttpError(ERROR_CODES.HARNESS_NOT_INSTALLED, "执行器未安装", "安装后重试");
        }
        return real.postMessage(id, text);
      },
    };
    const worker = new TeamWorker({
      store,
      dataDir: boot.dir,
      runtime: wrapped,
      service,
      backoffBaseMs: 0,
    });
    try {
      const task = service.createTask(teamId, {
        title: "装不上",
        description: "请处理",
        assignee_member_id: boot.jiaId,
      });
      await worker.tick();
      const attempts = store.listTeamAttempts(task.id);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0]!.status, "failed");
      assert.equal(store.getTeamTask(task.id)!.status, "failed");
      assert.equal(memberStatus(store, boot.jiaId), "failed");
      const member = store.getTeamMember(boot.jiaId)!;
      const lastError = JSON.parse(member.last_error_json ?? "{}") as { code?: string };
      assert.equal(lastError.code, ERROR_CODES.HARNESS_NOT_INSTALLED);

      const reset = service.resetMember(teamId, boot.jiaId);
      assert.equal(reset.status, "idle");
    } finally {
      boot.close();
    }
  });

  it("8 超过最大执行时限 → NXC-TEAM-TIMEOUT", async () => {
    const boot = await bootWorker({ maxAttemptMs: 300, noOutputTimeoutMs: 1_000_000 });
    const { store, service, worker, teamId } = boot;
    try {
      const task = service.createTask(teamId, {
        title: "慢任务",
        description: "请处理 [slow]",
        assignee_member_id: boot.jiaId,
        max_attempts: 1,
      });
      await worker.tick();
      assert.equal(store.listTeamAttempts(task.id).length, 1);
      await sleep(450);
      await worker.tick();

      const attempt = store.listTeamAttempts(task.id)[0]!;
      assert.equal(attempt.status, "failed");
      const error = JSON.parse(attempt.error_json ?? "{}") as { code?: string };
      assert.equal(error.code, ERROR_CODES.TEAM_TIMEOUT);
      assert.equal(store.getTeamTask(task.id)!.status, "failed");
      assert.equal(memberStatus(store, boot.jiaId), "idle");
    } finally {
      boot.close();
    }
  });

  it("9 无输出超时 → NXC-TEAM-TIMEOUT", async () => {
    const boot = await bootWorker({ noOutputTimeoutMs: 60, maxAttemptMs: 1_000_000 });
    const { store, service, worker, teamId } = boot;
    try {
      const task = service.createTask(teamId, {
        title: "静默任务",
        description: "请处理 [slow]",
        assignee_member_id: boot.jiaId,
        max_attempts: 1,
      });
      await worker.tick();
      assert.equal(store.listTeamAttempts(task.id).length, 1);
      await sleep(160);
      for (let i = 0; i < 10; i += 1) {
        await worker.tick();
        if (memberStatus(store, boot.jiaId) === "idle") break;
        await sleep(40);
      }

      const attempt = store.listTeamAttempts(task.id)[0]!;
      assert.equal(attempt.status, "failed");
      const error = JSON.parse(attempt.error_json ?? "{}") as { code?: string };
      assert.equal(error.code, ERROR_CODES.TEAM_TIMEOUT);
      assert.equal(store.getTeamTask(task.id)!.status, "failed");
      assert.equal(memberStatus(store, boot.jiaId), "idle");
    } finally {
      boot.close();
    }
  });

  it("10 损坏投递文件隔离", async () => {
    const boot = await bootWorker();
    const { store, service, worker, teamId } = boot;
    try {
      const sent = service.sendMessage(teamId, {
        from_member_id: boot.leadId,
        kind: "dm",
        to_member_id: boot.jiaId,
        body: "会被写坏",
      });
      const delivery = sent.deliveries[0]!;
      const file = join(mailboxDir(boot.dir, teamId, boot.jiaId), delivery.file_rel);
      const original = readFileSync(file, "utf8");
      writeFileSync(file, "{ 这不是合法 JSON", "utf8");

      await worker.tick();
      const row = store.getTeamDelivery(delivery.id)!;
      assert.equal(row.status, "quarantined");
      assert.ok(row.validation_error !== null && row.validation_error.length > 0);
      assert.ok(existsSync(join(quarantineDir(boot.dir, teamId, boot.jiaId), delivery.file_rel)));
      assert.ok(eventsOf(store, teamId).some((e) => e.type === "mailbox.quarantined"));
      assert.equal(memberStatus(store, boot.jiaId), "idle");
      assert.equal(store.latestTurn(boot.jiaSession), undefined);

      const repaired = service.repairInbox(teamId, boot.jiaId);
      assert.equal(repaired.remaining, 1);
      assert.equal(original.length > 0, true);
    } finally {
      boot.close();
    }
  });

  it("11 重启恢复 recover()", async () => {
    const boot = await bootWorker();
    const { store, service, worker, teamId } = boot;
    const old = new Date(Date.now() - 60_000).toISOString();
    const insertTurn = (sessionId: string, status: string, id: string): string => {
      store.insertTurn({
        id,
        session_id: sessionId,
        ordinal: store.nextOrdinal(sessionId),
        user_item_id: `user-${id}`,
        user_text: "崩溃前的一轮",
        status: status as never,
        harness_session_id: null,
        error_json: null,
        usage_json: null,
        started_at: old,
        ended_at: null,
        adapter_protocol_version: ADAPTER_PROTOCOL_VERSION,
      });
      return id;
    };
    const makeAttempt = (taskId: string, turnId: string | null, id: string): TeamAttemptRow => ({
      id,
      task_id: taskId,
      member_id: boot.jiaId,
      team_id: teamId,
      attempt_no: 1,
      status: "running",
      session_id: boot.jiaSession,
      turn_id: turnId,
      error_json: null,
      usage_json: null,
      result_text: null,
      created_at: old,
      started_at: old,
      ended_at: null,
    });
    try {
      // 场景 A：running turn 被 runtime.recover() 标成 interrupted。
      const taskA = service.createTask(teamId, {
        title: "崩溃任务",
        description: "请处理",
        assignee_member_id: boot.jiaId,
      });
      const turnA = insertTurn(boot.jiaSession, "running", "turn-a");
      store.updateTeamTask(taskA.id, { status: "running", attempt_count: 1 });
      store.insertTeamAttempt(makeAttempt(taskA.id, turnA, "attempt-a"));
      store.updateTeamMember(boot.jiaId, { status: "running" });

      boot.runtime.recover();
      worker.recover();

      const attemptA = store.getTeamAttempt("attempt-a")!;
      assert.equal(attemptA.status, "interrupted");
      assert.ok(attemptA.ended_at !== null);
      assert.equal(store.getTeamTask(taskA.id)!.status, "ready");
      assert.equal(memberStatus(store, boot.jiaId), "idle");
      const types = eventsOf(store, teamId).map((e) => e.type);
      assert.ok(types.includes("attempt.status"));
      assert.ok(types.includes("task.status"));
      assert.ok(types.includes("member.status"));

      // 场景 B：turn 已 succeeded → attempt/任务 succeeded。
      const taskB = service.createTask(teamId, {
        title: "已完成任务",
        description: "请处理",
        assignee_member_id: boot.jiaId,
      });
      const turnB = insertTurn(boot.jiaSession, "succeeded", "turn-b");
      store.updateTeamTask(taskB.id, { status: "running", attempt_count: 1 });
      store.insertTeamAttempt(makeAttempt(taskB.id, turnB, "attempt-b"));
      worker.recover();
      assert.equal(store.getTeamAttempt("attempt-b")!.status, "succeeded");
      assert.equal(store.getTeamTask(taskB.id)!.status, "succeeded");

      // 场景 C：turn 不存在 → attempt unknown、任务 review。
      const taskC = service.createTask(teamId, {
        title: "丢失轮次",
        description: "请处理",
        assignee_member_id: boot.jiaId,
      });
      store.updateTeamTask(taskC.id, { status: "running", attempt_count: 1 });
      store.insertTeamAttempt(makeAttempt(taskC.id, "turn-missing", "attempt-c"));
      worker.recover();
      assert.equal(store.getTeamAttempt("attempt-c")!.status, "unknown");
      assert.equal(store.getTeamTask(taskC.id)!.status, "review");

      // 场景 D：paused 团队里的 running 成员 → suspended。
      store.updateTeam(teamId, { status: "paused" });
      store.updateTeamMember(boot.jiaId, { status: "running" });
      worker.recover();
      assert.equal(memberStatus(store, boot.jiaId), "suspended");
    } finally {
      boot.close();
    }
  });

  it("12 start() / stop()", async () => {
    const boot = await bootWorker({ intervalMs: 20 });
    const { store, service, worker, teamId } = boot;
    try {
      const stop = worker.start();
      service.sendMessage(teamId, {
        from_member_id: boot.leadId,
        kind: "dm",
        to_member_id: boot.jiaId,
        body: "定时投递",
      });
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const rows = store.listTeamDeliveries(teamId, { recipientMemberId: boot.jiaId });
        if (rows.length > 0 && rows[0]!.status === "delivered") break;
        await sleep(20);
      }
      const delivered = store.listTeamDeliveries(teamId, { recipientMemberId: boot.jiaId });
      assert.equal(delivered[0]!.status, "delivered");
      stop();

      service.sendMessage(teamId, {
        from_member_id: boot.leadId,
        kind: "dm",
        to_member_id: boot.yiId,
        body: "停止后不再处理",
      });
      await sleep(150);
      const pending = store.listTeamDeliveries(teamId, { recipientMemberId: boot.yiId });
      assert.equal(pending[0]!.status, "pending");

      await waitTurnDone(store, boot.jiaSession);
      await worker.tick();
      const after = store.listTeamDeliveries(teamId, { recipientMemberId: boot.yiId });
      assert.equal(after[0]!.status, "delivered");
    } finally {
      worker.stop();
      boot.close();
    }
  });

  it("13 依赖链自动解锁：A 成功 → B 解锁 ready → B 成功 → C 解锁", async () => {
    const boot = await bootWorker();
    const { store, service, worker, teamId } = boot;
    try {
      const taskA = service.createTask(teamId, {
        title: "任务A",
        description: "请处理",
        assignee_member_id: boot.jiaId,
      });
      const taskB = service.createTask(teamId, {
        title: "任务B",
        description: "请处理",
        assignee_member_id: boot.yiId,
        depends_on: [taskA.id],
      });
      const taskC = service.createTask(teamId, {
        title: "任务C",
        description: "请处理",
        assignee_member_id: boot.leadId,
        depends_on: [taskB.id],
      });
      assert.equal(store.getTeamTask(taskA.id)!.status, "ready");
      assert.equal(store.getTeamTask(taskB.id)!.status, "blocked");
      assert.equal(store.getTeamTask(taskC.id)!.status, "blocked");

      // 第一 tick：只有 A 启动，B/C 仍 blocked。
      await worker.tick();
      assert.equal(memberStatus(store, boot.jiaId), "running");
      assert.equal(store.getTeamTask(taskA.id)!.status, "running");
      assert.equal(store.getTeamTask(taskB.id)!.status, "blocked");
      assert.equal(store.getTeamTask(taskC.id)!.status, "blocked");

      // A 成功 → B 解锁为 ready 并被乙启动；C 仍 blocked。
      await waitTurnDone(store, boot.jiaSession);
      await worker.tick();
      assert.equal(store.getTeamTask(taskA.id)!.status, "succeeded");
      assert.equal(store.getTeamTask(taskC.id)!.status, "blocked");
      assert.equal(memberStatus(store, boot.yiId), "running");
      assert.equal(store.getTeamTask(taskB.id)!.status, "running");

      const taskEvents = eventsOf(store, teamId).filter((e) => e.type === "task.status");
      const aDone = taskEvents.findIndex(
        (e) => (e.data.task as { id: string }).id === taskA.id && e.data.to === "succeeded",
      );
      const bUnblocked = taskEvents.findIndex(
        (e) =>
          (e.data.task as { id: string }).id === taskB.id &&
          e.data.from === "blocked" &&
          e.data.to === "ready",
      );
      assert.ok(aDone >= 0);
      assert.ok(bUnblocked > aDone);

      // B 成功 → C 解锁为 ready 并被 lead 启动。
      await waitTurnDone(store, boot.yiSession);
      await worker.tick();
      assert.equal(store.getTeamTask(taskB.id)!.status, "succeeded");
      assert.equal(memberStatus(store, boot.leadId), "running");
      assert.equal(store.getTeamTask(taskC.id)!.status, "running");
      const events2 = eventsOf(store, teamId).filter((e) => e.type === "task.status");
      assert.ok(
        events2.some(
          (e) =>
            (e.data.task as { id: string }).id === taskC.id &&
            e.data.from === "blocked" &&
            e.data.to === "ready",
        ),
      );

      await waitTurnDone(store, boot.leadSession);
      await worker.tick();

      for (const task of [taskA, taskB, taskC]) {
        const row = store.getTeamTask(task.id)!;
        assert.equal(row.status, "succeeded");
        assert.equal(row.attempt_count, 1);
      }
    } finally {
      boot.close();
    }
  });

  it("14 依赖任务失败 → 不解锁下游 blocked 任务", async () => {
    const boot = await bootWorker();
    const { store, service, worker, teamId } = boot;
    try {
      const taskA = service.createTask(teamId, {
        title: "会失败",
        description: "请处理 [fail]",
        assignee_member_id: boot.jiaId,
        max_attempts: 1,
      });
      const taskB = service.createTask(teamId, {
        title: "下游",
        description: "请处理",
        assignee_member_id: boot.yiId,
        depends_on: [taskA.id],
      });
      assert.equal(store.getTeamTask(taskB.id)!.status, "blocked");

      await worker.tick();
      await waitTurnDone(store, boot.jiaSession);
      await worker.tick();
      assert.equal(store.getTeamTask(taskA.id)!.status, "failed");

      for (let i = 0; i < 3; i += 1) await worker.tick();
      assert.equal(store.getTeamTask(taskB.id)!.status, "blocked");
      assert.equal(store.listTeamAttempts(taskB.id).length, 0);
      const unblockedEvents = eventsOf(store, teamId).filter(
        (e) =>
          e.type === "task.status" &&
          (e.data.task as { id: string }).id === taskB.id &&
          e.data.from === "blocked" &&
          e.data.to === "ready",
      );
      assert.equal(unblockedEvents.length, 0);
    } finally {
      boot.close();
    }
  });

  it("15 recover 路径：turn 已 succeeded → 下游 blocked 解锁为 ready", async () => {
    const boot = await bootWorker();
    const { store, service, worker, teamId } = boot;
    const old = new Date(Date.now() - 60_000).toISOString();
    try {
      const taskA = service.createTask(teamId, {
        title: "崩溃前完成",
        description: "请处理",
        assignee_member_id: boot.jiaId,
      });
      const taskB = service.createTask(teamId, {
        title: "下游",
        description: "请处理",
        assignee_member_id: boot.yiId,
        depends_on: [taskA.id],
      });
      store.insertTurn({
        id: "turn-recover-ok",
        session_id: boot.jiaSession,
        ordinal: store.nextOrdinal(boot.jiaSession),
        user_item_id: "user-turn-recover-ok",
        user_text: "崩溃前的一轮",
        status: "succeeded" as never,
        harness_session_id: null,
        error_json: null,
        usage_json: null,
        started_at: old,
        ended_at: null,
        adapter_protocol_version: ADAPTER_PROTOCOL_VERSION,
      });
      store.updateTeamTask(taskA.id, { status: "running", attempt_count: 1 });
      store.insertTeamAttempt({
        id: "attempt-recover-ok",
        task_id: taskA.id,
        member_id: boot.jiaId,
        team_id: teamId,
        attempt_no: 1,
        status: "running",
        session_id: boot.jiaSession,
        turn_id: "turn-recover-ok",
        error_json: null,
        usage_json: null,
        result_text: null,
        created_at: old,
        started_at: old,
        ended_at: null,
      });

      worker.recover();

      assert.equal(store.getTeamTask(taskA.id)!.status, "succeeded");
      assert.equal(store.getTeamTask(taskB.id)!.status, "ready");
      assert.ok(
        eventsOf(store, teamId).some(
          (e) =>
            e.type === "task.status" &&
            (e.data.task as { id: string }).id === taskB.id &&
            e.data.from === "blocked" &&
            e.data.to === "ready",
        ),
      );
    } finally {
      boot.close();
    }
  });

  it("16 startTask 竞态：postMessage 期间暂停团队 → 状态不被覆盖回 running", async () => {
    const boot = await bootWorker();
    const { store, service, teamId } = boot;
    const real = boot.runtime;
    let entered = false;
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cancelled: string[] = [];
    const wrapped: TeamWorkerRuntime = {
      listHarnesses: () => real.listHarnesses(),
      getSession: (id) => real.getSession(id),
      createSession: (input) => real.createSession(input),
      patchSession: (id, patch) => real.patchSession(id, patch),
      cancel: async (id) => {
        cancelled.push(id);
        return real.cancel(id);
      },
      postMessage: async (id, _text) => {
        entered = true;
        await gate;
        return { turn_id: "late-turn", user_item_id: "late-user", session: real.getSession(id) };
      },
    };
    const worker = new TeamWorker({
      store,
      dataDir: boot.dir,
      runtime: wrapped,
      service,
      backoffBaseMs: 0,
    });
    try {
      const task = service.createTask(teamId, {
        title: "竞态任务",
        description: "请处理",
        assignee_member_id: boot.jiaId,
      });
      const ticking = worker.tick();
      const deadline = Date.now() + 3000;
      while (!entered) {
        if (Date.now() > deadline) throw new Error("未进入 postMessage");
        await sleep(10);
      }

      await service.pauseTeam(teamId);
      const attemptId = store.listTeamAttempts(task.id)[0]!.id;
      assert.equal(store.getTeamAttempt(attemptId)!.status, "interrupted");
      assert.equal(store.getTeamTask(task.id)!.status, "ready");
      assert.equal(memberStatus(store, boot.jiaId), "suspended");

      release();
      await ticking;

      assert.equal(store.getTeamAttempt(attemptId)!.status, "interrupted");
      assert.equal(memberStatus(store, boot.jiaId), "suspended");
      assert.equal(store.getTeamTask(task.id)!.status, "ready");
      assert.ok(cancelled.includes(boot.jiaSession));
    } finally {
      boot.close();
    }
  });

  it("17 消息驱动轮次：pauseMember 取消轮次，恢复后不产生自动回复", async () => {
    const boot = await bootWorker();
    const { store, service, worker, teamId } = boot;
    try {
      service.sendMessage(teamId, {
        from_member_id: boot.leadId,
        kind: "dm",
        to_member_id: boot.jiaId,
        body: "请处理 [slow]",
      });
      await worker.tick();
      assert.equal(memberStatus(store, boot.jiaId), "running");

      await service.pauseMember(teamId, boot.jiaId);
      assert.equal(memberStatus(store, boot.jiaId), "suspended");

      await waitTurnDone(store, boot.jiaSession);
      assert.equal(store.latestTurn(boot.jiaSession)!.status, "cancelled");

      service.resumeMember(teamId, boot.jiaId);
      assert.equal(memberStatus(store, boot.jiaId), "idle");
      const before = store.listTeamMessages(teamId).length;
      await worker.tick();
      assert.equal(store.listTeamMessages(teamId).length, before);
      assert.equal(memberStatus(store, boot.jiaId), "idle");
    } finally {
      boot.close();
    }
  });

  it("18 deliverInbox 竞态：postMessage 期间暂停团队 → delivery 保持 pending", async () => {
    const boot = await bootWorker();
    const { store, service, teamId } = boot;
    const real = boot.runtime;
    let entered = false;
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cancelled: string[] = [];
    const wrapped: TeamWorkerRuntime = {
      listHarnesses: () => real.listHarnesses(),
      getSession: (id) => real.getSession(id),
      createSession: (input) => real.createSession(input),
      patchSession: (id, patch) => real.patchSession(id, patch),
      cancel: async (id) => {
        cancelled.push(id);
        return real.cancel(id);
      },
      postMessage: async (id, _text) => {
        entered = true;
        await gate;
        return { turn_id: "late-turn", user_item_id: "late-user", session: real.getSession(id) };
      },
    };
    const worker = new TeamWorker({
      store,
      dataDir: boot.dir,
      runtime: wrapped,
      service,
      backoffBaseMs: 0,
    });
    try {
      service.sendMessage(teamId, {
        from_member_id: boot.leadId,
        kind: "dm",
        to_member_id: boot.jiaId,
        body: "请处理",
      });
      const ticking = worker.tick();
      const deadline = Date.now() + 3000;
      while (!entered) {
        if (Date.now() > deadline) throw new Error("未进入 postMessage");
        await sleep(10);
      }

      await service.pauseTeam(teamId);
      release();
      await ticking;

      const rows = store.listTeamDeliveries(teamId, { recipientMemberId: boot.jiaId });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.status, "pending");
      assert.equal(memberStatus(store, boot.jiaId), "suspended");
      assert.ok(cancelled.includes(boot.jiaSession));
    } finally {
      boot.close();
    }
  });
});
