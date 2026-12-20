// M3-BE-06：团队运行时 HTTP 路由 + team.event WS 广播的集成测试。
// 真实 HTTP/WS + 临时 dataDir + mock 适配器；worker 默认关闭，用例手动 tick。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { WebSocket } from "ws";
import { createApp, type AppHandle, type TeamWiringOptions } from "../src/app.js";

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
  wsBase: string;
  dir: string;
}

async function bootTeams(teamsOptions: TeamWiringOptions = {}): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-team-api-"));
  roots.push(dir);
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    { teams: { startWorker: false, ...teamsOptions } },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return {
    app,
    base: `http://127.0.0.1:${address.port}`,
    wsBase: `ws://127.0.0.1:${address.port}`,
    dir,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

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

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("等待超时");
}

interface Fixture {
  parentId: string;
  teamId: string;
  leadId: string;
  jiaId: string;
  yiId: string;
  members: Json[];
}

/** 父会话 + lead + 甲/乙 两个成员，全部 mock 适配器。 */
async function makeTeam(b: Booted, name = "攻坚队"): Promise<Fixture> {
  const parent = await api(b, "POST", "/api/v1/sessions", {
    body: { harness: "mock", title: "parent" },
  });
  assert.equal(parent.status, 201);
  const parentId = parent.json.session.id as string;
  const created = await api(b, "POST", "/api/v1/teams", {
    body: {
      name,
      parent_session_id: parentId,
      lead: { name: "lead", harness_id: "mock" },
      members: [
        { name: "甲", harness_id: "mock" },
        { name: "乙", harness_id: "mock" },
      ],
    },
  });
  assert.equal(created.status, 201);
  const members = created.json.members as Json[];
  return {
    parentId,
    teamId: created.json.team.id as string,
    leadId: members[0].id as string,
    jiaId: members[1].id as string,
    yiId: members[2].id as string,
    members,
  };
}

describe("团队运行时 REST + team.event", () => {
  it("鉴权：不带 token 401", async () => {
    const b = await bootTeams();
    try {
      const res = await api(b, "GET", "/api/v1/teams", { token: null });
      assert.equal(res.status, 401);
      assert.equal(codeOf(res.json), "NXC-AUTH-UNAUTHORIZED");
    } finally {
      await b.app.close();
    }
  });

  it("创建与查询：201 / 列表 / 详情 / 409 / 404", async () => {
    const b = await bootTeams();
    try {
      const f = await makeTeam(b);
      assert.equal(f.members.length, 3);
      const created = await api(b, "GET", `/api/v1/teams/${f.teamId}`);
      assert.equal(created.status, 200);
      assert.equal(created.json.team.status, "active");
      assert.equal(created.json.team.lead_member_id, f.leadId);
      assert.deepEqual(created.json.tasks, []);

      const all = await api(b, "GET", "/api/v1/teams");
      assert.ok(all.json.teams.some((t: Json) => t.id === f.teamId));
      const scoped = await api(b, "GET", `/api/v1/teams?parent_session_id=${f.parentId}`);
      assert.ok(scoped.json.teams.some((t: Json) => t.id === f.teamId));
      const other = await api(b, "GET", "/api/v1/teams?parent_session_id=nope");
      assert.deepEqual(other.json.teams, []);

      const again = await api(b, "POST", "/api/v1/teams", {
        body: {
          name: "第二个",
          parent_session_id: f.parentId,
          lead: { name: "lead2", harness_id: "mock" },
        },
      });
      assert.equal(again.status, 409);
      assert.equal(codeOf(again.json), "NXC-TEAM-ALREADY_ACTIVE");

      const ghostParent = await api(b, "POST", "/api/v1/teams", {
        body: {
          name: "无父",
          parent_session_id: "ghost-session",
          lead: { name: "lead3", harness_id: "mock" },
        },
      });
      assert.equal(ghostParent.status, 404);
      assert.equal(codeOf(ghostParent.json), "NXC-SESSION-NOT_FOUND");
    } finally {
      await b.app.close();
    }
  });

  it("成员端点：新增 / 重名 / PATCH / pause / resume / reset / 幽灵成员", async () => {
    const b = await bootTeams();
    try {
      const f = await makeTeam(b);
      const added = await api(b, "POST", `/api/v1/teams/${f.teamId}/members`, {
        body: { name: "丙", harness_id: "mock" },
      });
      assert.equal(added.status, 201);
      assert.equal(added.json.member.name, "丙");

      const dup = await api(b, "POST", `/api/v1/teams/${f.teamId}/members`, {
        body: { name: "丙", harness_id: "mock" },
      });
      assert.equal(dup.status, 400);
      assert.equal(codeOf(dup.json), "NXC-VALIDATION-INVALID_REQUEST");

      const patched = await api(b, "PATCH", `/api/v1/teams/${f.teamId}/members/${f.jiaId}`, {
        body: { model: "mock-pro", name: "甲改" },
      });
      assert.equal(patched.status, 200);
      assert.equal(patched.json.member.model, "mock-pro");
      assert.equal(patched.json.member.name, "甲改");

      const paused = await api(b, "POST", `/api/v1/teams/${f.teamId}/members/${f.jiaId}/pause`);
      assert.equal(paused.status, 200);
      assert.equal(paused.json.member.status, "suspended");

      const resumed = await api(b, "POST", `/api/v1/teams/${f.teamId}/members/${f.jiaId}/resume`);
      assert.equal(resumed.json.member.status, "idle");

      const reset = await api(b, "POST", `/api/v1/teams/${f.teamId}/members/${f.jiaId}/reset`);
      assert.equal(reset.status, 409);
      assert.equal(codeOf(reset.json), "NXC-TEAM-INVALID_STATE");

      const ghost = await api(b, "POST", `/api/v1/teams/${f.teamId}/members/ghost/pause`);
      assert.equal(ghost.status, 404);
      assert.equal(codeOf(ghost.json), "NXC-TEAM-MEMBER_NOT_FOUND");
    } finally {
      await b.app.close();
    }
  });

  it("任务端点：依赖 / 成环 / 取消 / attempts", async () => {
    const b = await bootTeams();
    try {
      const f = await makeTeam(b);
      const t1 = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "T1", description: "第一件事" },
      });
      assert.equal(t1.status, 201);
      assert.equal(t1.json.task.status, "ready");
      const t1Id = t1.json.task.id as string;

      const t2 = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "T2", description: "第二件事", depends_on: [t1Id] },
      });
      assert.equal(t2.status, 201);
      assert.equal(t2.json.task.status, "blocked");
      const t2Id = t2.json.task.id as string;

      const list = await api(b, "GET", `/api/v1/teams/${f.teamId}/tasks`);
      assert.equal(list.json.tasks.length, 2);

      const cycle = await api(b, "PATCH", `/api/v1/teams/${f.teamId}/tasks/${t1Id}`, {
        body: { depends_on: [t2Id] },
      });
      assert.equal(cycle.status, 400);
      assert.equal(codeOf(cycle.json), "NXC-TEAM-INVALID_TASK");
      const t1After = await api(b, "GET", `/api/v1/teams/${f.teamId}/tasks`);
      const t1Row = t1After.json.tasks.find((t: Json) => t.id === t1Id);
      assert.deepEqual(t1Row.depends_on, []);

      const unblocked = await api(b, "PATCH", `/api/v1/teams/${f.teamId}/tasks/${t2Id}`, {
        body: { depends_on: [] },
      });
      assert.equal(unblocked.status, 200);
      assert.equal(unblocked.json.task.status, "ready");

      const cancelled = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks/${t2Id}/cancel`);
      assert.equal(cancelled.status, 200);
      assert.equal(cancelled.json.task.status, "cancelled");

      const twice = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks/${t2Id}/cancel`);
      assert.equal(twice.status, 409);

      const attempts = await api(b, "GET", `/api/v1/teams/${f.teamId}/tasks/${t2Id}/attempts`);
      assert.equal(attempts.status, 200);
      assert.deepEqual(attempts.json.attempts, []);
    } finally {
      await b.app.close();
    }
  });

  it("消息与收件箱：幂等 / 广播 / 校验 / 过滤 / 修复", async () => {
    const b = await bootTeams();
    try {
      const f = await makeTeam(b);
      const body = {
        from_member_id: f.leadId,
        kind: "dm",
        to_member_id: f.jiaId,
        body: "hi",
        client_message_id: "m1",
      };
      const sent = await api(b, "POST", `/api/v1/teams/${f.teamId}/messages`, { body });
      assert.equal(sent.status, 201);
      assert.equal(sent.json.deduped, false);
      assert.equal(sent.json.deliveries.length, 1);
      assert.equal(sent.json.deliveries[0].seq, 1);
      assert.equal(sent.json.deliveries[0].status, "pending");

      const dup = await api(b, "POST", `/api/v1/teams/${f.teamId}/messages`, { body });
      assert.equal(dup.status, 200);
      assert.equal(dup.json.deduped, true);

      const broadcast = await api(b, "POST", `/api/v1/teams/${f.teamId}/messages`, {
        body: { from_member_id: f.leadId, kind: "broadcast", body: "大家好" },
      });
      assert.equal(broadcast.status, 201);
      assert.equal(broadcast.json.deliveries.length, 2);

      const bad = await api(b, "POST", `/api/v1/teams/${f.teamId}/messages`, {
        body: { from_member_id: f.leadId, kind: "dm", body: "缺收件人" },
      });
      assert.equal(bad.status, 400);
      assert.equal(codeOf(bad.json), "NXC-VALIDATION-INVALID_REQUEST");

      const inbox = await api(b, "GET", `/api/v1/teams/${f.teamId}/members/${f.jiaId}/inbox`);
      assert.equal(inbox.status, 200);
      assert.equal(inbox.json.deliveries.length, 2);
      assert.equal(typeof inbox.json.cursor, "number");

      const pending = await api(
        b,
        "GET",
        `/api/v1/teams/${f.teamId}/members/${f.jiaId}/inbox?status=pending`,
      );
      assert.ok(pending.json.deliveries.every((d: Json) => d.status === "pending"));

      const bogus = await api(
        b,
        "GET",
        `/api/v1/teams/${f.teamId}/members/${f.jiaId}/inbox?status=bogus`,
      );
      assert.equal(bogus.status, 400);
      assert.equal(codeOf(bogus.json), "NXC-VALIDATION-INVALID_REQUEST");

      const repair = await api(
        b,
        "POST",
        `/api/v1/teams/${f.teamId}/members/${f.jiaId}/inbox/repair`,
      );
      assert.equal(repair.status, 200);
      assert.equal(typeof repair.json.repaired, "number");
      assert.equal(typeof repair.json.remaining, "number");
    } finally {
      await b.app.close();
    }
  });

  it("生命周期：pause / resume / archive 与终态 409", async () => {
    const b = await bootTeams();
    try {
      const f = await makeTeam(b);
      const paused = await api(b, "POST", `/api/v1/teams/${f.teamId}/pause`);
      assert.equal(paused.status, 200);
      assert.equal(paused.json.team.status, "paused");
      let detail = await api(b, "GET", `/api/v1/teams/${f.teamId}`);
      assert.ok(detail.json.members.every((m: Json) => m.status === "suspended"));

      const resumed = await api(b, "POST", `/api/v1/teams/${f.teamId}/resume`);
      assert.equal(resumed.json.team.status, "active");
      detail = await api(b, "GET", `/api/v1/teams/${f.teamId}`);
      assert.ok(detail.json.members.every((m: Json) => m.status === "idle"));

      const archived = await api(b, "POST", `/api/v1/teams/${f.teamId}/archive`);
      assert.equal(archived.json.team.status, "archived");
      detail = await api(b, "GET", `/api/v1/teams/${f.teamId}`);
      assert.ok(detail.json.members.every((m: Json) => m.status === "stopped"));

      const again = await api(b, "POST", `/api/v1/teams/${f.teamId}/archive`);
      assert.equal(again.status, 409);
      assert.equal(codeOf(again.json), "NXC-TEAM-INVALID_STATE");

      const readable = await api(b, "GET", `/api/v1/teams/${f.teamId}`);
      assert.equal(readable.status, 200);
      assert.equal(readable.json.team.status, "archived");
    } finally {
      await b.app.close();
    }
  });

  it("事件端点：分页 / 翻页不重复 / limit 越界", async () => {
    const b = await bootTeams();
    try {
      const f = await makeTeam(b);
      for (let i = 0; i < 4; i += 1) {
        await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
          body: { title: `T${i}`, description: "任务" },
        });
      }

      const page = await api(b, "GET", `/api/v1/teams/${f.teamId}/events?after_seq=0&limit=100`);
      assert.equal(page.status, 200);
      assert.equal(page.json.events[0].type, "team.created");
      assert.equal(page.json.events[0].data.team.id, f.teamId);
      assert.equal(typeof page.json.last_seq, "number");
      assert.equal(typeof page.json.head_seq, "number");
      assert.equal(page.json.has_more, false);

      const first = await api(b, "GET", `/api/v1/teams/${f.teamId}/events?after_seq=0&limit=2`);
      assert.equal(first.json.events.length, 2);
      assert.equal(first.json.has_more, true);
      const second = await api(
        b,
        "GET",
        `/api/v1/teams/${f.teamId}/events?after_seq=${first.json.last_seq}&limit=2`,
      );
      assert.equal(second.json.events.length, 2);
      const firstIds = first.json.events.map((e: Json) => e.seq);
      const secondIds = second.json.events.map((e: Json) => e.seq);
      assert.equal(firstIds.filter((s: number) => secondIds.includes(s)).length, 0);

      const tooBig = await api(b, "GET", `/api/v1/teams/${f.teamId}/events?limit=1001`);
      assert.equal(tooBig.status, 400);
      assert.equal(codeOf(tooBig.json), "NXC-VALIDATION-INVALID_REQUEST");
    } finally {
      await b.app.close();
    }
  });

  it("WS team.event 实时广播且不影响会话事件 seq", async () => {
    const b = await bootTeams();
    try {
      const f = await makeTeam(b);
      const messages: Json[] = [];
      const ws = new WebSocket(`${b.wsBase}/ws?token=${TOKEN}&after_seq=0`);
      let markReady = (): void => {};
      const ready = new Promise<void>((resolve) => {
        markReady = resolve;
      });
      ws.on("message", (data) => {
        const parsed = JSON.parse(String(data)) as Json;
        messages.push(parsed);
        if (parsed.type === "ready") markReady();
      });
      await ready;

      const before = await api(b, "GET", "/api/v1/events?after_seq=0&limit=1");
      const headBefore = before.json.head_seq as number;

      const task = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "T1", description: "任务" },
      });
      assert.equal(task.status, 201);

      await waitFor(() =>
        messages.some(
          (m) =>
            m.type === "team.event" &&
            m.event.team_id === f.teamId &&
            m.event.type === "task.created",
        ),
      );

      const after = await api(b, "GET", "/api/v1/events?after_seq=0&limit=1");
      assert.equal(after.json.head_seq, headBefore);
      ws.close();
    } finally {
      await b.app.close();
    }
  });

  it("404 族：幽灵团队", async () => {
    const b = await bootTeams();
    try {
      const paths: [string, string, unknown?][] = [
        ["GET", "/api/v1/teams/ghost"],
        ["POST", "/api/v1/teams/ghost/pause"],
        ["GET", "/api/v1/teams/ghost/tasks"],
        [
          "POST",
          "/api/v1/teams/ghost/messages",
          { from_member_id: "m1", kind: "dm", to_member_id: "m2", body: "hi" },
        ],
        ["POST", "/api/v1/teams/ghost/members/m1/inbox/repair"],
      ];
      for (const [method, path, body] of paths) {
        const res = await api(b, method, path, body === undefined ? {} : { body });
        assert.equal(res.status, 404, `${method} ${path}`);
        assert.equal(codeOf(res.json), "NXC-TEAM-NOT_FOUND", `${method} ${path}`);
      }
    } finally {
      await b.app.close();
    }
  });

  it("输入校验：未知字段、缺字段与负 after_seq 都是 400", async () => {
    const b = await bootTeams();
    try {
      const f = await makeTeam(b);
      const unknownField = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "T", description: "D", bogus: 1 },
      });
      assert.equal(unknownField.status, 400);
      assert.equal(codeOf(unknownField.json), "NXC-VALIDATION-INVALID_REQUEST");

      const missing = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks`, {
        body: { title: "只有标题" },
      });
      assert.equal(missing.status, 400);

      const emptyPatch = await api(b, "PATCH", `/api/v1/teams/${f.teamId}/members/${f.jiaId}`, {
        body: {},
      });
      assert.equal(emptyPatch.status, 400);

      const negative = await api(b, "GET", `/api/v1/teams/${f.teamId}/events?after_seq=-1`);
      assert.equal(negative.status, 400);
      assert.equal(codeOf(negative.json), "NXC-VALIDATION-INVALID_REQUEST");
    } finally {
      await b.app.close();
    }
  });

  it("worker 关闭时不自动轮次；手动 tick 后投递并进入 running", async () => {
    const b = await bootTeams();
    try {
      const f = await makeTeam(b);
      const sent = await api(b, "POST", `/api/v1/teams/${f.teamId}/messages`, {
        body: { from_member_id: f.leadId, kind: "dm", to_member_id: f.jiaId, body: "hi" },
      });
      assert.equal(sent.status, 201);
      await new Promise((resolve) => setTimeout(resolve, 150));
      let inbox = await api(b, "GET", `/api/v1/teams/${f.teamId}/members/${f.jiaId}/inbox`);
      assert.equal(inbox.json.deliveries[0].status, "pending");

      await b.app.worker.tick();

      inbox = await api(b, "GET", `/api/v1/teams/${f.teamId}/members/${f.jiaId}/inbox`);
      assert.equal(inbox.json.deliveries[0].status, "delivered");
      const detail = await api(b, "GET", `/api/v1/teams/${f.teamId}`);
      const jia = detail.json.members.find((m: Json) => m.id === f.jiaId);
      assert.equal(jia.status, "running");
    } finally {
      await b.app.close();
    }
  });

  it("worker 启动：自动投递；close() 正常返回且无残留定时器", async () => {
    const b = await bootTeams({ startWorker: true, worker: { intervalMs: 20 } });
    try {
      const f = await makeTeam(b);
      const sent = await api(b, "POST", `/api/v1/teams/${f.teamId}/messages`, {
        body: { from_member_id: f.leadId, kind: "dm", to_member_id: f.jiaId, body: "hi" },
      });
      assert.equal(sent.status, 201);

      const deadline = Date.now() + 3000;
      let status = "pending";
      while (Date.now() < deadline && status !== "delivered") {
        const inbox = await api(b, "GET", `/api/v1/teams/${f.teamId}/members/${f.jiaId}/inbox`);
        status = inbox.json.deliveries[0].status as string;
        if (status !== "delivered") await new Promise((resolve) => setTimeout(resolve, 40));
      }
      assert.equal(status, "delivered");
    } finally {
      await b.app.close();
    }

    // close() 之后再起一个实例：残留定时器不得影响进程自然退出。
    const second = await bootTeams();
    const parent = await api(second, "POST", "/api/v1/sessions", {
      body: { harness: "mock", title: "parent" },
    });
    assert.equal(parent.status, 201);
    await second.app.close();
  });
});
