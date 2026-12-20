// TeamService 消息/收件箱 + 团队与成员生命周期（04c）测试。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES, type TeamEvent } from "@nexuscore/contracts";
import { defaultAdapters } from "../src/adapters/index.js";
import { Store } from "../src/db.js";
import { HttpError } from "../src/errors.js";
import { AdapterRegistry } from "../src/registry.js";
import { SessionRuntime } from "../src/runtime.js";
import {
  listQuarantined,
  mailboxDir,
  quarantineDelivery,
  quarantineDir,
  readDelivery,
} from "../src/teams/mailbox.js";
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

function boot(): Boot {
  const dir = mkdtempSync(join(tmpdir(), "team-msg-"));
  roots.push(dir);
  const store = new Store(dir);
  const registry = new AdapterRegistry();
  for (const adapter of defaultAdapters(dir)) {
    registry.register(adapter);
  }
  const runtime = new SessionRuntime(store, registry);
  const service = new TeamService({ store, dataDir: dir, runtime });
  const events: TeamEvent[] = [];
  service.subscribe((event) => {
    events.push(event);
  });
  return { dir, store, runtime, service, events };
}

interface TeamFixture {
  teamId: string;
  leadId: string;
  jiaId: string;
  yiId: string;
  memberIds: string[];
  sessionIds: string[];
}

async function makeTeam(b: Boot, maxMessages?: number): Promise<TeamFixture> {
  const parent = await b.runtime.createSession({ harness: "mock", title: "parent" });
  const created = await b.service.createTeam({
    name: "攻坚队",
    parent_session_id: parent.id,
    lead: { name: "lead", harness_id: "mock" },
    members: [
      { name: "甲", harness_id: "mock" },
      { name: "乙", harness_id: "mock" },
    ],
    ...(maxMessages === undefined ? {} : { max_messages: maxMessages }),
  });
  return {
    teamId: created.team.id,
    leadId: created.members[0]!.id,
    jiaId: created.members[1]!.id,
    yiId: created.members[2]!.id,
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

/** 布置一个 running 任务 + running 尝试。 */
function seedRunning(
  b: Boot,
  f: TeamFixture,
  opts: { attemptCount: number; maxAttempts: number; memberIndex?: number },
): { taskId: string; attemptId: string } {
  const memberIndex = opts.memberIndex ?? 1;
  const task = b.service.createTask(f.teamId, {
    title: "任务",
    description: "描述",
    assignee_member_id: f.memberIds[memberIndex]!,
    max_attempts: opts.maxAttempts,
  });
  b.store.updateTeamTask(task.id, {
    status: "running",
    attempt_count: opts.attemptCount,
    started_at: new Date().toISOString(),
  });
  b.store.updateTeamMember(f.memberIds[memberIndex]!, { status: "running" });
  const attemptId = `attempt-${task.id}`;
  b.store.insertTeamAttempt({
    id: attemptId,
    task_id: task.id,
    member_id: f.memberIds[memberIndex]!,
    team_id: f.teamId,
    attempt_no: opts.attemptCount + 1,
    status: "running",
    session_id: f.sessionIds[memberIndex]!,
    turn_id: null,
    error_json: null,
    usage_json: null,
    result_text: null,
    created_at: new Date().toISOString(),
    started_at: new Date().toISOString(),
    ended_at: null,
  });
  return { taskId: task.id, attemptId };
}

describe("TeamService 消息与信箱（04c）", () => {
  it("dm：落盘、收件箱与事件", async () => {
    const b = boot();
    const f = await makeTeam(b);
    const sent = b.service.sendMessage(f.teamId, {
      from_member_id: f.leadId,
      kind: "dm",
      to_member_id: f.jiaId,
      body: "你好甲",
    });
    assert.equal(sent.deduped, false);
    assert.equal(sent.message.kind, "dm");
    assert.equal(sent.message.to_member_id, f.jiaId);
    assert.equal(sent.message.from_member_id, f.leadId);
    assert.equal(sent.message.auto_reply, false);
    assert.equal(sent.deliveries.length, 1);
    const delivery = sent.deliveries[0]!;
    assert.equal(delivery.recipient_member_id, f.jiaId);
    assert.equal(delivery.seq, 1);
    assert.equal(delivery.status, "pending");
    assert.match(delivery.file_rel, /^00000001-.*\.json$/);

    const file = join(mailboxDir(b.dir, f.teamId, f.jiaId), delivery.file_rel);
    assert.ok(existsSync(file));
    const read = readDelivery(b.dir, f.teamId, f.jiaId, delivery.file_rel);
    assert.equal(read.ok, true);
    if (read.ok) {
      assert.equal(read.payload.message_id, sent.message.id);
      assert.equal(read.payload.from_member_id, f.leadId);
      assert.equal(read.payload.body, "你好甲");
      assert.equal(read.payload.auto_reply, false);
      assert.equal(read.payload.seq, 1);
    }

    assert.equal(b.service.getInbox(f.teamId, f.jiaId).deliveries.length, 1);
    assert.equal(b.service.getInbox(f.teamId, f.yiId).deliveries.length, 0);
    lastEventOf(b.events, "message.created");
    lastEventOf(b.events, "delivery.updated");
  });

  it("broadcast：每人独立 seq 与独立目录，发送者无投递", async () => {
    const b = boot();
    const f = await makeTeam(b);
    const sent = b.service.sendMessage(f.teamId, {
      from_member_id: f.leadId,
      kind: "broadcast",
      body: "全员注意",
    });
    assert.equal(sent.message.kind, "broadcast");
    assert.equal(sent.message.to_member_id, null);
    assert.equal(sent.deliveries.length, 2);
    for (const delivery of sent.deliveries) {
      assert.equal(delivery.seq, 1);
      assert.ok(existsSync(join(mailboxDir(b.dir, f.teamId, delivery.recipient_member_id), delivery.file_rel)));
    }
    assert.equal(b.service.getInbox(f.teamId, f.leadId).deliveries.length, 0);
  });

  it("seq 递增且每个收件人独立", async () => {
    const b = boot();
    const f = await makeTeam(b);
    b.service.sendMessage(f.teamId, { from_member_id: f.leadId, kind: "broadcast", body: "一" });
    b.service.sendMessage(f.teamId, { from_member_id: f.leadId, kind: "broadcast", body: "二" });
    const dm = b.service.sendMessage(f.teamId, {
      from_member_id: f.jiaId,
      kind: "dm",
      to_member_id: f.yiId,
      body: "甲给乙",
    });
    assert.equal(dm.deliveries[0]!.seq, 3);
    const yi = b.service.getInbox(f.teamId, f.yiId);
    // B4：cursor 是真消费位点，还没投出去就是 0，不再先跑到头。
    assert.equal(yi.cursor, 0);
    assert.deepEqual(yi.deliveries.map((d) => d.seq), [1, 2, 3]);
    const jia = b.service.getInbox(f.teamId, f.jiaId);
    assert.equal(jia.cursor, 0);
  });

  it("幂等：同 client_message_id 第二次 deduped", async () => {
    const b = boot();
    const f = await makeTeam(b);
    const first = b.service.sendMessage(f.teamId, {
      from_member_id: f.leadId,
      kind: "dm",
      to_member_id: f.jiaId,
      body: "只发一次",
      client_message_id: "c1",
    });
    const second = b.service.sendMessage(f.teamId, {
      from_member_id: f.leadId,
      kind: "dm",
      to_member_id: f.jiaId,
      body: "只发一次",
      client_message_id: "c1",
    });
    assert.equal(second.deduped, true);
    assert.equal(second.message.id, first.message.id);
    assert.deepEqual(second.deliveries, first.deliveries);
    assert.equal(b.store.countTeamMessages(f.teamId), 1);
    assert.equal(b.service.getInbox(f.teamId, f.jiaId).deliveries.length, 1);
  });

  it("负向：非成员 / 自己发自己 / 归档团队 / 幽灵团队", async () => {
    const b = boot();
    const f = await makeTeam(b);
    expectCode(
      () => b.service.sendMessage(f.teamId, { from_member_id: "ghost", kind: "broadcast", body: "x" }),
      ERROR_CODES.TEAM_MESSAGE_INVALID,
    );
    expectCode(
      () =>
        b.service.sendMessage(f.teamId, {
          from_member_id: f.leadId,
          kind: "dm",
          to_member_id: "ghost",
          body: "x",
        }),
      ERROR_CODES.TEAM_MESSAGE_INVALID,
    );
    expectCode(
      () =>
        b.service.sendMessage(f.teamId, {
          from_member_id: f.leadId,
          kind: "dm",
          to_member_id: f.leadId,
          body: "x",
        }),
      ERROR_CODES.TEAM_MESSAGE_INVALID,
    );
    expectCode(
      () =>
        b.service.sendMessage(f.teamId, {
          from_member_id: f.leadId,
          kind: "broadcast",
          to_member_id: f.jiaId,
          body: "x",
        }),
      ERROR_CODES.TEAM_MESSAGE_INVALID,
    );
    expectCode(
      () => b.service.sendMessage("ghost-team", { from_member_id: f.leadId, kind: "broadcast", body: "x" }),
      ERROR_CODES.TEAM_NOT_FOUND,
    );
    b.store.updateTeam(f.teamId, { status: "archived" });
    expectCode(
      () => b.service.sendMessage(f.teamId, { from_member_id: f.leadId, kind: "broadcast", body: "x" }),
      ERROR_CODES.TEAM_INVALID_STATE,
    );
  });

  it("限额：第 3 条超限，幂等优先于限额", async () => {
    const b = boot();
    const f = await makeTeam(b, 2);
    b.service.sendMessage(f.teamId, {
      from_member_id: f.leadId,
      kind: "dm",
      to_member_id: f.jiaId,
      body: "1",
      client_message_id: "c1",
    });
    b.service.sendMessage(f.teamId, { from_member_id: f.leadId, kind: "broadcast", body: "2" });
    expectCode(
      () => b.service.sendMessage(f.teamId, { from_member_id: f.leadId, kind: "broadcast", body: "3" }),
      ERROR_CODES.TEAM_LIMIT_EXCEEDED,
    );
    const again = b.service.sendMessage(f.teamId, {
      from_member_id: f.leadId,
      kind: "dm",
      to_member_id: f.jiaId,
      body: "1",
      client_message_id: "c1",
    });
    assert.equal(again.deduped, true);
  });

  it("sendAutoReply：auto_reply 标记、落盘与负向", async () => {
    const b = boot();
    const f = await makeTeam(b, 3);
    const reply = b.service.sendAutoReply(f.teamId, {
      from_member_id: f.jiaId,
      to_member_id: f.leadId,
      body: "收到",
      in_reply_to_message_id: "msg-1",
    });
    assert.equal(reply.message.auto_reply, true);
    assert.equal(reply.message.kind, "dm");
    assert.equal(reply.message.client_message_id, null);
    assert.equal(reply.message.in_reply_to_message_id, "msg-1");
    const delivery = reply.deliveries[0]!;
    const read = readDelivery(b.dir, f.teamId, f.leadId, delivery.file_rel);
    assert.equal(read.ok, true);
    if (read.ok) {
      assert.equal(read.payload.auto_reply, true);
    }
    expectCode(
      () => b.service.sendAutoReply(f.teamId, { from_member_id: f.jiaId, to_member_id: f.leadId, body: "   " }),
      ERROR_CODES.TEAM_MESSAGE_INVALID,
    );
    expectCode(
      () => b.service.sendAutoReply(f.teamId, { from_member_id: f.jiaId, to_member_id: "ghost", body: "x" }),
      ERROR_CODES.TEAM_MESSAGE_INVALID,
    );
    b.service.sendMessage(f.teamId, { from_member_id: f.leadId, kind: "broadcast", body: "占额度" });
    b.service.sendMessage(f.teamId, { from_member_id: f.leadId, kind: "broadcast", body: "占额度2" });
    expectCode(
      () => b.service.sendAutoReply(f.teamId, { from_member_id: f.jiaId, to_member_id: f.leadId, body: "超限" }),
      ERROR_CODES.TEAM_LIMIT_EXCEEDED,
    );
  });

  it("getInbox：status 过滤、cursor 与负向", async () => {
    const b = boot();
    const f = await makeTeam(b);
    const a = b.service.sendMessage(f.teamId, {
      from_member_id: f.leadId,
      kind: "dm",
      to_member_id: f.jiaId,
      body: "一",
    });
    const c = b.service.sendMessage(f.teamId, {
      from_member_id: f.leadId,
      kind: "dm",
      to_member_id: f.jiaId,
      body: "二",
    });
    const d = b.service.sendMessage(f.teamId, {
      from_member_id: f.leadId,
      kind: "dm",
      to_member_id: f.jiaId,
      body: "三",
    });
    b.store.updateTeamDelivery(a.deliveries[0]!.id, { status: "delivered", acknowledged_at: "2026-01-01T00:00:00.000Z" });
    b.store.updateTeamDelivery(c.deliveries[0]!.id, { status: "quarantined", validation_error: "坏" });

    const all = b.service.getInbox(f.teamId, f.jiaId);
    assert.equal(all.deliveries.length, 3);
    // 已确认的 1 + 隔离的 2，pending 的 3 还没消费。
    assert.equal(all.cursor, 2);
    const pending = b.service.getInbox(f.teamId, f.jiaId, { status: "pending" });
    assert.equal(pending.deliveries.length, 1);
    assert.equal(pending.deliveries[0]!.id, d.deliveries[0]!.id);
    assert.equal(pending.cursor, 2);

    expectCode(() => b.service.getInbox(f.teamId, "ghost"), ERROR_CODES.TEAM_MEMBER_NOT_FOUND);
    expectCode(() => b.service.getInbox("ghost-team", f.jiaId), ERROR_CODES.TEAM_NOT_FOUND);
  });

  it("repairInbox：隔离文件恢复为 pending", async () => {
    const b = boot();
    const f = await makeTeam(b);
    const sent = b.service.sendMessage(f.teamId, {
      from_member_id: f.leadId,
      kind: "dm",
      to_member_id: f.jiaId,
      body: "会被隔离",
    });
    const delivery = sent.deliveries[0]!;
    assert.equal(quarantineDelivery(b.dir, f.teamId, f.jiaId, delivery.file_rel), true);
    b.store.updateTeamDelivery(delivery.id, { status: "quarantined", validation_error: "坏" });

    const result = b.service.repairInbox(f.teamId, f.jiaId);
    assert.deepEqual(result, { repaired: 1, remaining: 0 });
    const row = b.store.getTeamDelivery(delivery.id);
    assert.equal(row?.status, "pending");
    assert.equal(row?.validation_error, null);
    assert.equal(readDelivery(b.dir, f.teamId, f.jiaId, delivery.file_rel).ok, true);
    lastEventOf(b.events, "delivery.updated");
    const repairedEvent = lastEventOf(b.events, "mailbox.repaired");
    assert.equal(repairedEvent.data.repaired, 1);
  });

  it("repairInbox：坏文件留在隔离区", async () => {
    const b = boot();
    const f = await makeTeam(b);
    const qdir = quarantineDir(b.dir, f.teamId, f.jiaId);
    mkdirSync(qdir, { recursive: true });
    writeFileSync(join(qdir, "00000009-broken.json"), "{ not json", "utf8");
    const result = b.service.repairInbox(f.teamId, f.jiaId);
    assert.ok(result.remaining >= 1);
    assert.ok(listQuarantined(b.dir, f.teamId, f.jiaId).includes("00000009-broken.json"));
  });
});

describe("TeamService 生命周期（04c）", () => {
  it("pauseTeam / resumeTeam：尝试中断、任务回退、成员挂起", async () => {
    const b = boot();
    const f = await makeTeam(b);
    const retryable = seedRunning(b, f, { attemptCount: 0, maxAttempts: 3 });
    const exhausted = seedRunning(b, f, { attemptCount: 3, maxAttempts: 3, memberIndex: 2 });

    const paused = await b.service.pauseTeam(f.teamId);
    assert.equal(paused.status, "paused");
    for (const id of f.memberIds) {
      assert.equal(b.store.getTeamMember(id)?.status, "suspended");
    }
    const attempt = b.store.getTeamAttempt(retryable.attemptId);
    assert.equal(attempt?.status, "interrupted");
    assert.notEqual(attempt?.ended_at, null);
    assert.equal(b.store.getTeamTask(retryable.taskId)?.status, "ready");
    // B4-3：暂停不吃 attempt，用尽了也不因为暂停 failed。
    assert.equal(b.store.getTeamTask(exhausted.taskId)?.status, "ready");
    lastEventOf(b.events, "team.paused");
    lastEventOf(b.events, "member.status");
    lastEventOf(b.events, "attempt.status");
    lastEventOf(b.events, "task.status");

    await expectCodeAsync(() => b.service.pauseTeam(f.teamId), ERROR_CODES.TEAM_INVALID_STATE);

    const resumed = b.service.resumeTeam(f.teamId);
    assert.equal(resumed.status, "active");
    for (const id of f.memberIds) {
      assert.equal(b.store.getTeamMember(id)?.status, "idle");
    }
    lastEventOf(b.events, "team.resumed");
    expectCode(() => b.service.resumeTeam(f.teamId), ERROR_CODES.TEAM_INVALID_STATE);
  });

  it("archiveTeam：取消尝试与任务，成员全部 stopped", async () => {
    const b = boot();
    const f = await makeTeam(b);
    const running = seedRunning(b, f, { attemptCount: 1, maxAttempts: 3 });

    const archived = await b.service.archiveTeam(f.teamId);
    assert.equal(archived.status, "archived");
    assert.equal(b.store.getTeamAttempt(running.attemptId)?.status, "cancelled");
    assert.equal(b.store.getTeamTask(running.taskId)?.status, "cancelled");
    for (const id of f.memberIds) {
      assert.equal(b.store.getTeamMember(id)?.status, "stopped");
    }
    lastEventOf(b.events, "team.archived");
    await expectCodeAsync(() => b.service.archiveTeam(f.teamId), ERROR_CODES.TEAM_INVALID_STATE);
  });

  it("成员生命周期：pause / resume / reset", async () => {
    const b = boot();
    const f = await makeTeam(b);

    const paused = await b.service.pauseMember(f.teamId, f.jiaId);
    assert.equal(paused.status, "suspended");
    lastEventOf(b.events, "member.status");

    const resumed = b.service.resumeMember(f.teamId, f.jiaId);
    assert.equal(resumed.status, "idle");
    expectCode(() => b.service.resumeMember(f.teamId, f.jiaId), ERROR_CODES.TEAM_INVALID_STATE);

    b.store.updateTeamMember(f.yiId, {
      status: "failed",
      last_error_json: JSON.stringify({ code: "X", message: "炸了" }),
    });
    const reset = b.service.resetMember(f.teamId, f.yiId);
    assert.equal(reset.status, "idle");
    assert.equal(reset.last_error, null);
    expectCode(() => b.service.resetMember(f.teamId, f.jiaId), ERROR_CODES.TEAM_INVALID_STATE);

    await expectCodeAsync(
      () => b.service.pauseMember(f.teamId, "ghost"),
      ERROR_CODES.TEAM_MEMBER_NOT_FOUND,
    );

    await b.service.pauseTeam(f.teamId);
    expectCode(() => b.service.resumeMember(f.teamId, f.jiaId), ERROR_CODES.TEAM_INVALID_STATE);
  });
});
