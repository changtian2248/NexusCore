import { describe, expect, it } from "vitest";
import type { Team, TeamEvent, TeamMember, TeamTask } from "@nexuscore/contracts";
import {
  appendTeamEvent,
  applyTeamEventToDetail,
  MAX_TEAM_EVENTS,
  sortTeamsForList,
  upsertMember,
  upsertTask,
  type TeamDetail,
} from "./teamState.js";

const TEAM: Team = {
  id: "t-1",
  name: "团队一",
  parent_session_id: "p1",
  status: "active",
  lead_member_id: "m-1",
  max_messages: 100,
  created_at: "2026-12-18T00:00:00.000Z",
  updated_at: "2026-12-18T00:00:00.000Z",
};

function makeMember(id: string, status: TeamMember["status"] = "idle"): TeamMember {
  return {
    id,
    team_id: "t-1",
    name: `成员-${id}`,
    role: "member",
    harness_id: "mock",
    harness_slot: null,
    harness_profile: null,
    model: null,
    effort: null,
    permission_mode: null,
    writable_scope: null,
    status,
    session_id: `s-${id}`,
    last_error: null,
    created_at: "2026-12-18T00:00:00.000Z",
    updated_at: "2026-12-18T00:00:00.000Z",
  };
}

function makeTask(id: string, status: TeamTask["status"] = "pending"): TeamTask {
  return {
    id,
    team_id: "t-1",
    title: `任务-${id}`,
    description: "描述",
    acceptance: null,
    assignee_member_id: null,
    status,
    priority: 0,
    depends_on: [],
    writable_scope: null,
    artifacts: [],
    max_attempts: 3,
    attempt_count: 0,
    result_summary: null,
    created_by_member_id: null,
    created_at: "2026-12-18T00:00:00.000Z",
    updated_at: "2026-12-18T00:00:00.000Z",
    started_at: null,
    ended_at: null,
  };
}

function makeEvent(
  type: string,
  data: Record<string, unknown>,
  overrides: Partial<TeamEvent> = {},
): TeamEvent {
  return {
    seq: 1,
    team_id: "t-1",
    ts: "2026-12-18T00:00:00.000Z",
    type,
    data,
    ...overrides,
  };
}

function makeDetail(): TeamDetail {
  return { team: TEAM, members: [makeMember("m-1")], tasks: [makeTask("k-1")] };
}

describe("teamState：事件归并", () => {
  it("member.created 追加、member.status 按 id 替换；task 同理；不可变更新", () => {
    const detail = makeDetail();

    const added = applyTeamEventToDetail(
      detail,
      makeEvent("member.created", { member: makeMember("m-2") }),
    );
    expect(added).not.toBe(detail);
    expect(added?.members.map((m) => m.id)).toEqual(["m-1", "m-2"]);
    expect(detail.members).toHaveLength(1);

    const updated = applyTeamEventToDetail(
      detail,
      makeEvent("member.status", { member: makeMember("m-1", "running") }),
    );
    expect(updated?.members).toHaveLength(1);
    expect(updated?.members[0]?.status).toBe("running");
    expect(detail.members[0]?.status).toBe("idle");

    const taskAdded = applyTeamEventToDetail(detail, makeEvent("task.created", { task: makeTask("k-2") }));
    expect(taskAdded?.tasks.map((t) => t.id)).toEqual(["k-1", "k-2"]);

    const taskUpdated = applyTeamEventToDetail(
      detail,
      makeEvent("task.status", { task: makeTask("k-1", "running") }),
    );
    expect(taskUpdated?.tasks).toHaveLength(1);
    expect(taskUpdated?.tasks[0]?.status).toBe("running");
  });

  it("team.paused 替换 team；其它 team_id / 无关事件 / null 详情返回原引用", () => {
    const detail = makeDetail();

    const paused = applyTeamEventToDetail(
      detail,
      makeEvent("team.paused", { team: { ...TEAM, status: "paused" } }),
    );
    expect(paused?.team.status).toBe("paused");
    expect(detail.team.status).toBe("active");

    const otherTeam = applyTeamEventToDetail(
      detail,
      makeEvent("member.created", { member: makeMember("m-9") }, { team_id: "t-other" }),
    );
    expect(otherTeam).toBe(detail);

    const unrelated = applyTeamEventToDetail(detail, makeEvent("attempt.status", { attempt: { id: "a-1" } }));
    expect(unrelated).toBe(detail);

    const message = applyTeamEventToDetail(detail, makeEvent("message.created", { message: { id: "x" } }));
    expect(message).toBe(detail);

    expect(applyTeamEventToDetail(null, makeEvent("team.paused", { team: TEAM }))).toBeNull();
  });

  it("appendTeamEvent：按 seq 去重、升序、超过 cap 保留最后 cap 条", () => {
    const events: TeamEvent[] = [
      makeEvent("team.created", {}, { seq: 1 }),
      makeEvent("team.updated", {}, { seq: 3 }),
    ];

    const deduped = appendTeamEvent(events, makeEvent("team.updated", {}, { seq: 3 }));
    expect(deduped).toHaveLength(2);

    const sorted = appendTeamEvent(events, makeEvent("team.paused", {}, { seq: 2 }));
    expect(sorted.map((e) => e.seq)).toEqual([1, 2, 3]);

    const capped = appendTeamEvent(events, makeEvent("team.paused", {}, { seq: 2 }), 2);
    expect(capped.map((e) => e.seq)).toEqual([2, 3]);

    expect(MAX_TEAM_EVENTS).toBe(300);
  });

  it("upsertMember / upsertTask：追加与替换", () => {
    const members = [makeMember("m-1")];
    expect(upsertMember(members, makeMember("m-2")).map((m) => m.id)).toEqual(["m-1", "m-2"]);
    expect(upsertMember(members, makeMember("m-1", "failed"))[0]?.status).toBe("failed");
    expect(members[0]?.status).toBe("idle");

    const tasks = [makeTask("k-1")];
    expect(upsertTask(tasks, makeTask("k-2")).map((t) => t.id)).toEqual(["k-1", "k-2"]);
    expect(upsertTask(tasks, makeTask("k-1", "succeeded"))[0]?.status).toBe("succeeded");
    expect(tasks[0]?.status).toBe("pending");
  });

  it("sortTeamsForList：active → paused → archived/completed，同组 created_at 降序、id 降序", () => {
    const teams: Team[] = [
      { ...TEAM, id: "t-archived", status: "archived", created_at: "2026-12-18T03:00:00.000Z" },
      { ...TEAM, id: "t-active-old", status: "active", created_at: "2026-12-18T01:00:00.000Z" },
      { ...TEAM, id: "t-paused", status: "paused", created_at: "2026-12-18T02:00:00.000Z" },
      { ...TEAM, id: "t-active-b", status: "active", created_at: "2026-12-18T02:00:00.000Z" },
      { ...TEAM, id: "t-active-a", status: "active", created_at: "2026-12-18T02:00:00.000Z" },
    ];

    expect(sortTeamsForList(teams).map((t) => t.id)).toEqual([
      "t-active-b",
      "t-active-a",
      "t-active-old",
      "t-paused",
      "t-archived",
    ]);
    expect(teams[0]?.id).toBe("t-archived");
  });
});
