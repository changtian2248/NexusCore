import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type {
  TeamAttemptRow,
  TeamDeliveryRow,
  TeamMemberRow,
  TeamMessageRow,
  TeamRow,
  TeamTaskRow,
} from "../src/db.js";
import { Store } from "../src/db.js";

const root = mkdtempSync(join(tmpdir(), "nexuscore-team-store-"));
after(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 上临时目录偶发被占用，不影响断言。
  }
});

const store = new Store(join(root, "main"));

function teamRow(id: string, parentSessionId: string, status: string, createdAt: string): TeamRow {
  return {
    id,
    name: `团队-${id}`,
    parent_session_id: parentSessionId,
    status,
    lead_member_id: null,
    max_messages: 200,
    created_at: createdAt,
    updated_at: createdAt,
  };
}

function memberRow(id: string, teamId: string, name: string, createdAt: string): TeamMemberRow {
  return {
    id,
    team_id: teamId,
    name,
    role: "member",
    harness_id: "claude-code",
    harness_slot: null,
    harness_profile: null,
    model: "m4",
    effort: null,
    permission_mode: null,
    writable_scope_json: null,
    status: "idle",
    session_id: `sess-${id}`,
    last_error_json: null,
    created_at: createdAt,
    updated_at: createdAt,
  };
}

function taskRow(id: string, teamId: string, createdAt: string): TeamTaskRow {
  return {
    id,
    team_id: teamId,
    title: `任务-${id}`,
    description: "描述",
    acceptance: null,
    assignee_member_id: null,
    status: "pending",
    priority: 5,
    depends_on_json: "[]",
    writable_scope_json: null,
    artifacts_json: "[]",
    max_attempts: 3,
    attempt_count: 0,
    result_summary: null,
    created_by_member_id: null,
    created_at: createdAt,
    updated_at: createdAt,
    started_at: null,
    ended_at: null,
  };
}

function attemptRow(
  id: string,
  taskId: string,
  teamId: string,
  memberId: string,
  attemptNo: number,
  status: string,
  createdAt: string,
): TeamAttemptRow {
  return {
    id,
    task_id: taskId,
    member_id: memberId,
    team_id: teamId,
    attempt_no: attemptNo,
    status,
    session_id: `sess-${memberId}`,
    turn_id: null,
    error_json: null,
    usage_json: null,
    result_text: null,
    created_at: createdAt,
    started_at: null,
    ended_at: null,
  };
}

function messageRow(
  id: string,
  teamId: string,
  fromMemberId: string,
  clientMessageId: string | null,
  createdAt: string,
): TeamMessageRow {
  return {
    id,
    client_message_id: clientMessageId,
    team_id: teamId,
    from_member_id: fromMemberId,
    kind: "broadcast",
    to_member_id: null,
    body: `正文-${id}`,
    auto_reply: 0,
    in_reply_to_message_id: null,
    created_at: createdAt,
  };
}

function deliveryRow(
  id: string,
  teamId: string,
  messageId: string,
  recipientMemberId: string,
  seq: number,
  status: string,
): TeamDeliveryRow {
  return {
    id,
    team_id: teamId,
    message_id: messageId,
    recipient_member_id: recipientMemberId,
    seq,
    status,
    delivered_at: null,
    delivered_turn_id: null,
    validation_error: null,
    file_rel: `mailbox/${recipientMemberId}/${seq}.json`,
    created_at: "2026-01-01T00:00:00.000Z",
  };
}

describe("团队运行时 Store", () => {
  it("迁移：新库建表成功，close 后同目录重开数据仍在", () => {
    const dir = join(root, "migrate");
    const first = new Store(dir);
    const versions = first.db
      .prepare("SELECT version FROM schema_migrations ORDER BY version ASC")
      .all() as { version: number }[];
    assert.deepEqual(
      versions.map((row) => Number(row.version)),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23],
    );
    first.insertTeam(teamRow("t-mig", "s-mig", "active", "2026-01-01T00:00:00.000Z"));
    first.close();

    const reopened = new Store(dir);
    assert.equal(reopened.getTeam("t-mig")?.name, "团队-t-mig");
    assert.equal(reopened.getTeam("t-mig")?.max_messages, 200);
    reopened.close();
  });

  it("团队 CRUD：insert/get/list/active/update", () => {
    store.insertTeam(teamRow("t-1", "s-a", "active", "2026-01-01T00:00:01.000Z"));
    // B4：一个父会话一个活动团队现在是数据库约束，paused 的那支换个父会话。
    store.insertTeam(teamRow("t-2", "s-a2", "paused", "2026-01-01T00:00:02.000Z"));
    assert.throws(() => store.insertTeam(teamRow("t-dup", "s-a", "active", "2026-01-01T00:00:06.000Z")));
    store.insertTeam(teamRow("t-3", "s-a", "archived", "2026-01-01T00:00:03.000Z"));
    store.insertTeam(teamRow("t-4", "s-a", "completed", "2026-01-01T00:00:04.000Z"));
    store.insertTeam(teamRow("t-5", "s-b", "active", "2026-01-01T00:00:05.000Z"));

    assert.equal(store.getTeam("t-1")?.parent_session_id, "s-a");
    assert.equal(store.getTeam("不存在"), undefined);

    const all = store.listTeams();
    assert.equal(all.length, 5);
    assert.deepEqual(
      all.map((row) => row.id),
      ["t-5", "t-4", "t-3", "t-2", "t-1"],
    );
    assert.deepEqual(
      store.listTeams("s-b").map((row) => row.id),
      ["t-5"],
    );

    assert.deepEqual(
      store.activeTeamsForParent("s-a").map((row) => row.id),
      ["t-1"],
    );

    store.updateTeam("t-1", { status: "paused", lead_member_id: "m-1", updated_at: "2026-02-01T00:00:00.000Z" });
    const updated = store.getTeam("t-1");
    assert.equal(updated?.status, "paused");
    assert.equal(updated?.lead_member_id, "m-1");
    assert.equal(updated?.name, "团队-t-1");
    assert.equal(updated?.max_messages, 200);
    assert.equal(updated?.updated_at, "2026-02-01T00:00:00.000Z");

    store.updateTeam("t-1", { lead_member_id: null });
    assert.equal(store.getTeam("t-1")?.lead_member_id, null);
  });

  it("成员 CRUD：唯一约束、findByName、update", () => {
    store.insertTeam(teamRow("tm-1", "s-tm-1", "active", "2026-01-02T00:00:00.000Z"));
    store.insertTeam(teamRow("tm-2", "s-tm-2", "active", "2026-01-02T00:00:01.000Z"));

    store.insertTeamMember(memberRow("m-1", "tm-1", "甲", "2026-01-02T00:00:01.000Z"));
    store.insertTeamMember(memberRow("m-2", "tm-1", "乙", "2026-01-02T00:00:02.000Z"));
    store.insertTeamMember(memberRow("m-3", "tm-2", "甲", "2026-01-02T00:00:03.000Z"));

    assert.equal(store.getTeamMember("m-1")?.name, "甲");
    assert.deepEqual(
      store.listTeamMembers("tm-1").map((row) => row.id),
      ["m-1", "m-2"],
    );
    assert.equal(store.findTeamMemberByName("tm-1", "乙")?.id, "m-2");
    assert.equal(store.findTeamMemberByName("tm-1", "丙"), undefined);

    assert.throws(() => store.insertTeamMember(memberRow("m-4", "tm-1", "甲", "2026-01-02T00:00:04.000Z")));

    store.updateTeamMember("m-1", {
      status: "running",
      writable_scope_json: JSON.stringify(["apps/server"]),
      last_error_json: JSON.stringify({ message: "boom" }),
      updated_at: "2026-03-01T00:00:00.000Z",
    });
    const updated = store.getTeamMember("m-1");
    assert.equal(updated?.status, "running");
    assert.equal(updated?.writable_scope_json, JSON.stringify(["apps/server"]));
    assert.equal(updated?.last_error_json, JSON.stringify({ message: "boom" }));
    assert.equal(updated?.team_id, "tm-1");
    assert.equal(updated?.created_at, "2026-01-02T00:00:01.000Z");

    const illegalMemberPatch = { team_id: "tm-2" } as unknown as Parameters<
      Store["updateTeamMember"]
    >[1];
    assert.throws(() => store.updateTeamMember("m-1", illegalMemberPatch));
  });

  it("任务 CRUD：JSON 列原样往返、数值列正确", () => {
    store.insertTeam(teamRow("tt-1", "s-tt-1", "active", "2026-01-03T00:00:00.000Z"));
    const depends = JSON.stringify(["task-0", "task-x"]);
    const artifacts = JSON.stringify([{ kind: "file", ref: "docs/a.md", label: "A" }]);
    const row = taskRow("task-1", "tt-1", "2026-01-03T00:00:01.000Z");
    row.depends_on_json = depends;
    row.artifacts_json = artifacts;
    row.writable_scope_json = JSON.stringify(["apps/server/src"]);
    row.attempt_count = 2;
    row.max_attempts = 5;
    store.insertTeamTask(row);
    store.insertTeamTask(taskRow("task-2", "tt-1", "2026-01-03T00:00:02.000Z"));

    const got = store.getTeamTask("task-1");
    assert.equal(got?.depends_on_json, depends);
    assert.equal(got?.artifacts_json, artifacts);
    assert.equal(got?.writable_scope_json, JSON.stringify(["apps/server/src"]));
    assert.equal(got?.attempt_count, 2);
    assert.equal(got?.max_attempts, 5);
    assert.equal(got?.priority, 5);

    assert.deepEqual(
      store.listTeamTasks("tt-1").map((r) => r.id),
      ["task-1", "task-2"],
    );

    store.updateTeamTask("task-1", {
      status: "running",
      attempt_count: 3,
      started_at: "2026-03-02T00:00:00.000Z",
      result_summary: "进行中",
    });
    const updated = store.getTeamTask("task-1");
    assert.equal(updated?.status, "running");
    assert.equal(updated?.attempt_count, 3);
    assert.equal(updated?.started_at, "2026-03-02T00:00:00.000Z");
    assert.equal(updated?.result_summary, "进行中");
    assert.equal(updated?.title, "任务-task-1");
    const illegalTaskPatch = { id: "x" } as unknown as Parameters<Store["updateTeamTask"]>[1];
    assert.throws(() => store.updateTeamTask("task-1", illegalTaskPatch));
  });

  it("尝试 CRUD：按 attempt_no 升序、唯一约束、按状态过滤、update", () => {
    store.insertTeam(teamRow("ta-1", "s-ta-1", "active", "2026-01-04T00:00:00.000Z"));
    store.insertTeamMember(memberRow("ma-1", "ta-1", "甲", "2026-01-04T00:00:00.000Z"));
    store.insertTeamTask(taskRow("taska", "ta-1", "2026-01-04T00:00:00.000Z"));

    store.insertTeamAttempt(attemptRow("at-2", "taska", "ta-1", "ma-1", 2, "running", "2026-01-04T00:00:02.000Z"));
    store.insertTeamAttempt(attemptRow("at-1", "taska", "ta-1", "ma-1", 1, "failed", "2026-01-04T00:00:01.000Z"));
    store.insertTeamAttempt(attemptRow("at-3", "taska", "ta-1", "ma-1", 3, "queued", "2026-01-04T00:00:03.000Z"));

    assert.deepEqual(
      store.listTeamAttempts("taska").map((r) => r.id),
      ["at-1", "at-2", "at-3"],
    );
    assert.equal(store.getTeamAttempt("at-2")?.attempt_no, 2);

    assert.throws(() =>
      store.insertTeamAttempt(attemptRow("at-4", "taska", "ta-1", "ma-1", 1, "queued", "2026-01-04T00:00:04.000Z")),
    );

    assert.deepEqual(
      store.listTeamAttemptsByStatus("ta-1", ["running", "queued"]).map((r) => r.id),
      ["at-2", "at-3"],
    );
    assert.deepEqual(store.listTeamAttemptsByStatus("ta-1", []), []);

    store.updateTeamAttempt("at-2", {
      status: "succeeded",
      turn_id: "turn-9",
      error_json: null,
      result_text: "完成",
      ended_at: "2026-03-03T00:00:00.000Z",
    });
    const updated = store.getTeamAttempt("at-2");
    assert.equal(updated?.status, "succeeded");
    assert.equal(updated?.turn_id, "turn-9");
    assert.equal(updated?.result_text, "完成");
    assert.equal(updated?.ended_at, "2026-03-03T00:00:00.000Z");
    assert.equal(updated?.attempt_no, 2);
  });

  it("消息：client_message_id 去重、NULL 共存、count 与列表", () => {
    store.insertTeam(teamRow("tmsg-1", "s-tmsg-1", "active", "2026-01-05T00:00:00.000Z"));
    store.insertTeamMember(memberRow("mm-1", "tmsg-1", "甲", "2026-01-05T00:00:00.000Z"));

    store.insertTeamMessage(messageRow("msg-1", "tmsg-1", "mm-1", "c-1", "2026-01-05T00:00:01.000Z"));
    store.insertTeamMessage(messageRow("msg-2", "tmsg-1", "mm-1", null, "2026-01-05T00:00:02.000Z"));
    store.insertTeamMessage(messageRow("msg-3", "tmsg-1", "mm-1", null, "2026-01-05T00:00:03.000Z"));

    assert.equal(store.getTeamMessage("msg-1")?.body, "正文-msg-1");
    assert.equal(store.getTeamMessageByClientId("tmsg-1", "c-1")?.id, "msg-1");
    assert.equal(store.getTeamMessageByClientId("tmsg-1", "c-2"), undefined);
    assert.equal(store.countTeamMessages("tmsg-1"), 3);
    assert.deepEqual(
      store.listTeamMessages("tmsg-1").map((r) => r.id),
      ["msg-1", "msg-2", "msg-3"],
    );

    assert.throws(() =>
      store.insertTeamMessage(messageRow("msg-4", "tmsg-1", "mm-1", "c-1", "2026-01-05T00:00:04.000Z")),
    );
    assert.equal(store.countTeamMessages("tmsg-1"), 3);
  });

  it("投递：seq 按收件人递增、唯一约束、pending 过滤、update", () => {
    store.insertTeam(teamRow("td-1", "s-td-1", "active", "2026-01-06T00:00:00.000Z"));
    store.insertTeamMember(memberRow("md-1", "td-1", "甲", "2026-01-06T00:00:00.000Z"));
    store.insertTeamMember(memberRow("md-2", "td-1", "乙", "2026-01-06T00:00:01.000Z"));
    store.insertTeamMessage(messageRow("dmsg-1", "td-1", "md-1", null, "2026-01-06T00:00:01.000Z"));
    store.insertTeamMessage(messageRow("dmsg-2", "td-1", "md-1", null, "2026-01-06T00:00:02.000Z"));

    assert.equal(store.nextTeamDeliverySeq("md-1"), 1);
    assert.equal(store.nextTeamDeliverySeq("md-2"), 1);

    store.insertTeamDelivery(deliveryRow("d-1", "td-1", "dmsg-1", "md-1", 1, "pending"));
    assert.equal(store.nextTeamDeliverySeq("md-1"), 2);
    assert.equal(store.nextTeamDeliverySeq("md-2"), 1);

    store.insertTeamDelivery(deliveryRow("d-2", "td-1", "dmsg-2", "md-1", 2, "pending"));
    store.insertTeamDelivery(deliveryRow("d-3", "td-1", "dmsg-1", "md-2", 1, "pending"));

    assert.throws(() =>
      store.insertTeamDelivery(deliveryRow("d-4", "td-1", "dmsg-1", "md-1", 3, "pending")),
    );

    assert.deepEqual(
      store.listTeamDeliveriesByMessage("dmsg-1").map((r) => r.id),
      ["d-1", "d-3"],
    );
    assert.deepEqual(
      store.listPendingTeamDeliveries("md-1").map((r) => r.id),
      ["d-1", "d-2"],
    );
    assert.deepEqual(
      store.listTeamDeliveries("td-1").map((r) => r.id),
      ["d-1", "d-2", "d-3"],
    );
    assert.deepEqual(
      store.listTeamDeliveries("td-1", { recipientMemberId: "md-2" }).map((r) => r.id),
      ["d-3"],
    );

    store.updateTeamDelivery("d-1", {
      status: "delivered",
      delivered_at: "2026-03-04T00:00:00.000Z",
      delivered_turn_id: "turn-1",
      validation_error: null,
    });
    const updated = store.getTeamDelivery("d-1");
    assert.equal(updated?.status, "delivered");
    assert.equal(updated?.delivered_at, "2026-03-04T00:00:00.000Z");
    assert.equal(updated?.delivered_turn_id, "turn-1");
    assert.equal(updated?.seq, 1);

    assert.deepEqual(
      store.listPendingTeamDeliveries("md-1").map((r) => r.id),
      ["d-2"],
    );

    store.updateTeamDelivery("d-2", { status: "quarantined", validation_error: "坏 JSON" });
    assert.equal(store.getTeamDelivery("d-2")?.validation_error, "坏 JSON");
    assert.deepEqual(
      store.listTeamDeliveries("td-1", { status: "quarantined" }).map((r) => r.id),
      ["d-2"],
    );
  });

  it("团队事件：seq 递增、过滤 team / afterSeq / limit、headSeq", () => {
    store.insertTeam(teamRow("te-1", "s-te-1", "active", "2026-01-07T00:00:00.000Z"));
    store.insertTeam(teamRow("te-2", "s-te-2", "active", "2026-01-07T00:00:01.000Z"));

    assert.equal(store.headTeamEventSeq("te-1"), 0);

    const e1 = store.appendTeamEvent({ team_id: "te-1", ts: "2026-01-07T00:00:01.000Z", type: "team.created", data_json: "{}" });
    const e2 = store.appendTeamEvent({ team_id: "te-1", ts: "2026-01-07T00:00:02.000Z", type: "member.created", data_json: "{\"a\":1}" });
    const e3 = store.appendTeamEvent({ team_id: "te-1", ts: "2026-01-07T00:00:03.000Z", type: "task.created", data_json: "{}" });
    const other = store.appendTeamEvent({ team_id: "te-2", ts: "2026-01-07T00:00:04.000Z", type: "team.created", data_json: "{}" });

    assert.equal(e1.seq, 1);
    assert.equal(e2.seq, 2);
    assert.equal(e3.seq, 3);
    assert.equal(other.seq, 4);
    assert.equal(e2.data_json, "{\"a\":1}");

    assert.equal(store.headTeamEventSeq("te-1"), 3);
    assert.equal(store.headTeamEventSeq("te-2"), 4);

    assert.deepEqual(
      store.listTeamEvents("te-1", 0, 10).map((r) => r.seq),
      [1, 2, 3],
    );
    assert.deepEqual(
      store.listTeamEvents("te-1", 1, 10).map((r) => r.seq),
      [2, 3],
    );
    assert.deepEqual(
      store.listTeamEvents("te-1", 0, 2).map((r) => r.seq),
      [1, 2],
    );
    assert.deepEqual(
      store.listTeamEvents("te-2", 0, 10).map((r) => r.seq),
      [4],
    );
  });
});
