import { describe, expect, it } from "vitest";
import type { Team, TeamEvent, TeamMember, TeamTask } from "@nexuscore/contracts";
import { ApiError, createApi, type FetchLike } from "./api.js";

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): { readonly fetchImpl: FetchLike; readonly calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetchImpl, calls };
}

async function captureError(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error("预期应抛出 ApiError");
}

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

const MEMBER: TeamMember = {
  id: "m-1",
  team_id: "t-1",
  name: "主控",
  role: "lead",
  harness_id: "mock",
  harness_slot: null,
  harness_profile: null,
  model: null,
  effort: null,
  permission_mode: null,
  writable_scope: null,
  status: "idle",
  session_id: "s-1",
  last_error: null,
  created_at: "2026-12-18T00:00:00.000Z",
  updated_at: "2026-12-18T00:00:00.000Z",
};

const TASK: TeamTask = {
  id: "k-1",
  team_id: "t-1",
  title: "任务一",
  description: "描述",
  acceptance: null,
  assignee_member_id: "m-1",
  status: "pending",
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

const EVENT: TeamEvent = {
  seq: 1,
  team_id: "t-1",
  ts: "2026-12-18T00:00:00.000Z",
  type: "team.created",
  data: { team: TEAM },
};

describe("teamsApi：团队端点路径与解析", () => {
  it("listTeams 拼接 parent_session_id", async () => {
    const plain = makeFetch(() => jsonResponse({ teams: [TEAM] }));
    const api = createApi(plain.fetchImpl);
    const teams = await api.listTeams();
    expect(teams).toEqual([TEAM]);
    expect(plain.calls[0]?.url).toBe("/api/v1/teams");
    expect(plain.calls[0]?.init?.method ?? "GET").toBe("GET");

    const scoped = makeFetch(() => jsonResponse({ teams: [TEAM] }));
    await createApi(scoped.fetchImpl).listTeams("p1");
    expect(scoped.calls[0]?.url).toBe("/api/v1/teams?parent_session_id=p1");
  });

  it("createTeam 发 POST + JSON body；响应缺 team 时抛 ApiError", async () => {
    const ok = makeFetch(() => jsonResponse({ team: TEAM, members: [MEMBER] }));
    const body = {
      name: "团队一",
      parent_session_id: "p1",
      lead: { name: "主控", harness_id: "mock" },
    };
    const created = await createApi(ok.fetchImpl).createTeam(body);
    expect(created).toEqual({ team: TEAM, members: [MEMBER] });
    expect(ok.calls[0]?.url).toBe("/api/v1/teams");
    expect(ok.calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(ok.calls[0]?.init?.body))).toEqual(body);

    const bad = makeFetch(() => jsonResponse({ members: [] }));
    const error = await captureError(createApi(bad.fetchImpl).createTeam(body));
    expect(error.code.length).toBeGreaterThan(0);
  });

  it("getTeamDetail / pauseTeam / archiveTeam 路径与返回；错误信封带 code/message/hint", async () => {
    const detail = makeFetch(() =>
      jsonResponse({ team: TEAM, members: [MEMBER], tasks: [TASK] }),
    );
    const api = createApi(detail.fetchImpl);
    const result = await api.getTeamDetail("t-1");
    expect(result).toEqual({ team: TEAM, members: [MEMBER], tasks: [TASK] });
    expect(detail.calls[0]?.url).toBe("/api/v1/teams/t-1");

    const actions = makeFetch(() => jsonResponse({ team: { ...TEAM, status: "paused" } }));
    const actionApi = createApi(actions.fetchImpl);
    expect((await actionApi.pauseTeam("t-1")).status).toBe("paused");
    expect((await actionApi.archiveTeam("t-1")).status).toBe("paused");
    expect(actions.calls[0]?.url).toBe("/api/v1/teams/t-1/pause");
    expect(actions.calls[0]?.init?.method).toBe("POST");
    expect(actions.calls[1]?.url).toBe("/api/v1/teams/t-1/archive");

    const failing = makeFetch(() =>
      jsonResponse(
        { error: { code: "NXC-TEAM-NOT-FOUND", message: "团队不存在", hint: "刷新列表" } },
        404,
      ),
    );
    const error = await captureError(createApi(failing.fetchImpl).getTeamDetail("nope"));
    expect(error.code).toBe("NXC-TEAM-NOT-FOUND");
    expect(error.message).toBe("团队不存在");
    expect(error.hint).toBe("刷新列表");
    expect(error.status).toBe(404);

    const badRequest = makeFetch(() =>
      jsonResponse({ error: { code: "NXC-VALIDATION", message: "参数错误", hint: null } }, 400),
    );
    const badError = await captureError(createApi(badRequest.fetchImpl).pauseTeam("t-1"));
    expect(badError.code).toBe("NXC-VALIDATION");
    expect(badError.status).toBe(400);
  });

  it("sendTeamMessage 返回 message/deliveries/deduped（含去重响应）", async () => {
    const message = {
      id: "msg-1",
      client_message_id: "c-1",
      team_id: "t-1",
      from_member_id: "m-1",
      kind: "dm" as const,
      to_member_id: "m-2",
      body: "你好",
      auto_reply: false,
      in_reply_to_message_id: null,
      created_at: "2026-12-18T00:00:00.000Z",
    };
    const body = { from_member_id: "m-1", kind: "dm" as const, to_member_id: "m-2", body: "你好" };

    const ok = makeFetch(() => jsonResponse({ message, deliveries: [], deduped: true }));
    const sent = await createApi(ok.fetchImpl).sendTeamMessage("t-1", body);
    expect(sent.message).toEqual(message);
    expect(sent.deliveries).toEqual([]);
    expect(sent.deduped).toBe(true);
    expect(ok.calls[0]?.url).toBe("/api/v1/teams/t-1/messages");
    expect(ok.calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(ok.calls[0]?.init?.body))).toEqual(body);

    const plain = makeFetch(() => jsonResponse({ message, deliveries: [] }));
    const fallback = await createApi(plain.fetchImpl).sendTeamMessage("t-1", body);
    expect(fallback.deduped).toBe(false);
  });

  it("getInbox / listTeamEvents / repairInbox 路径与查询串", async () => {
    const inbox = makeFetch(() => jsonResponse({ deliveries: [], cursor: 3 }));
    const api = createApi(inbox.fetchImpl);
    const result = await api.getInbox("t-1", "m-1", "pending");
    expect(result).toEqual({ deliveries: [], cursor: 3 });
    expect(inbox.calls[0]?.url).toBe("/api/v1/teams/t-1/members/m-1/inbox?status=pending");

    const events = makeFetch(() =>
      jsonResponse({ events: [EVENT], last_seq: 1, head_seq: 4, has_more: true }),
    );
    const page = await createApi(events.fetchImpl).listTeamEvents("t-1", 5, 50);
    expect(page).toEqual({ events: [EVENT], last_seq: 1, head_seq: 4, has_more: true });
    expect(events.calls[0]?.url).toBe("/api/v1/teams/t-1/events?after_seq=5&limit=50");

    const repair = makeFetch(() => jsonResponse({ repaired: 2, remaining: 0 }));
    const repaired = await createApi(repair.fetchImpl).repairInbox("t-1", "m-1");
    expect(repaired).toEqual({ repaired: 2, remaining: 0 });
    expect(repair.calls[0]?.url).toBe("/api/v1/teams/t-1/members/m-1/inbox/repair");
    expect(repair.calls[0]?.init?.method).toBe("POST");
  });

  it("任务相关端点：create / update / cancel / attempts", async () => {
    const attempt = {
      id: "a-1",
      task_id: "k-1",
      member_id: "m-1",
      team_id: "t-1",
      attempt_no: 1,
      status: "queued" as const,
      session_id: "s-1",
      turn_id: null,
      error: null,
      usage: null,
      result_text: null,
      created_at: "2026-12-18T00:00:00.000Z",
      started_at: null,
      ended_at: null,
    };
    const calls = makeFetch((url) => {
      if (url.endsWith("/attempts")) return jsonResponse({ attempts: [attempt] });
      return jsonResponse({ task: TASK });
    });
    const api = createApi(calls.fetchImpl);

    const createBody = { title: "任务一", description: "描述" };
    expect(await api.createTeamTask("t-1", createBody)).toEqual(TASK);
    expect(calls.calls[0]?.url).toBe("/api/v1/teams/t-1/tasks");
    expect(calls.calls[0]?.init?.method).toBe("POST");

    expect(await api.updateTeamTask("t-1", "k-1", { title: "改名" })).toEqual(TASK);
    expect(calls.calls[1]?.url).toBe("/api/v1/teams/t-1/tasks/k-1");
    expect(calls.calls[1]?.init?.method).toBe("PATCH");
    expect(JSON.parse(String(calls.calls[1]?.init?.body))).toEqual({ title: "改名" });

    expect(await api.cancelTeamTask("t-1", "k-1")).toEqual(TASK);
    expect(calls.calls[2]?.url).toBe("/api/v1/teams/t-1/tasks/k-1/cancel");
    expect(calls.calls[2]?.init?.method).toBe("POST");

    expect(await api.listTeamAttempts("t-1", "k-1")).toEqual([attempt]);
    expect(calls.calls[3]?.url).toBe("/api/v1/teams/t-1/tasks/k-1/attempts");
    expect(calls.calls[3]?.init?.method ?? "GET").toBe("GET");

    const list = makeFetch(() => jsonResponse({ tasks: [TASK] }));
    expect(await createApi(list.fetchImpl).listTeamTasks("t-1")).toEqual([TASK]);
    expect(list.calls[0]?.url).toBe("/api/v1/teams/t-1/tasks");
  });

  it("成员相关端点：add / patch / pause / resume / reset", async () => {
    const calls = makeFetch(() => jsonResponse({ member: MEMBER }));
    const api = createApi(calls.fetchImpl);

    await api.addTeamMember("t-1", { name: "成员", harness_id: "mock" });
    await api.patchTeamMember("t-1", "m-1", { name: "改名" });
    await api.pauseTeamMember("t-1", "m-1");
    await api.resumeTeamMember("t-1", "m-1");
    await api.resetTeamMember("t-1", "m-1");

    expect(calls.calls.map((call) => call.url)).toEqual([
      "/api/v1/teams/t-1/members",
      "/api/v1/teams/t-1/members/m-1",
      "/api/v1/teams/t-1/members/m-1/pause",
      "/api/v1/teams/t-1/members/m-1/resume",
      "/api/v1/teams/t-1/members/m-1/reset",
    ]);
    expect(calls.calls[1]?.init?.method).toBe("PATCH");
    expect(calls.calls[2]?.init?.method).toBe("POST");
  });
});
