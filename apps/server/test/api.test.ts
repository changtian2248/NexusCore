import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ERROR_CODES, type SessionView } from "@nexuscore/contracts";
import { api, boot, errorCode, sessionOf, type TestApp } from "./support.js";

describe("http api", () => {
  let app: TestApp;
  before(async () => {
    app = await boot();
  });
  after(async () => {
    await app.close();
  });

  it("rejects a missing token and a wrong token", async () => {
    const missing = await api(app, "GET", "/api/v1/health", { token: null });
    assert.equal(missing.status, 401);
    assert.equal(errorCode(missing.json), ERROR_CODES.AUTH_UNAUTHORIZED);

    const wrong = await api(app, "GET", "/api/v1/health", { token: "nope" });
    assert.equal(wrong.status, 401);
  });

  it("404s an unknown route", async () => {
    const res = await api(app, "GET", "/api/v1/nope");
    assert.equal(res.status, 404);
    assert.equal(errorCode(res.json), ERROR_CODES.NOT_FOUND_ROUTE);
  });

  it("serves health", async () => {
    const res = await api(app, "GET", "/api/v1/health");
    assert.equal(res.status, 200);
    const body = res.json as { status: string; api_version: string };
    assert.equal(body.status, "ok");
    assert.equal(body.api_version, "1.0.0");
  });

  it("lists the mock harness", async () => {
    const res = await api(app, "GET", "/api/v1/harnesses");
    const harnesses = (res.json as { harnesses: { id: string; availability: string }[] }).harnesses;
    const mock = harnesses.find((item) => item.id === "mock");
    assert.ok(mock);
    assert.equal(mock.availability, "simulated");
    assert.ok(harnesses.some((item) => item.id === "cc-haha"));
  });

  it("404s an unknown harness and its models", async () => {
    const res = await api(app, "GET", "/api/v1/harnesses/ghost/models");
    assert.equal(res.status, 404);
    assert.equal(errorCode(res.json), ERROR_CODES.HARNESS_NOT_FOUND);
  });

  it("rejects a bad body and an unknown harness", async () => {
    const empty = await api(app, "POST", "/api/v1/sessions", { body: {} });
    assert.equal(empty.status, 400);
    assert.equal(errorCode(empty.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);

    const missing = await api(app, "POST", "/api/v1/sessions", { body: { harness: "ghost" } });
    assert.equal(missing.status, 404);
    assert.equal(errorCode(missing.json), ERROR_CODES.HARNESS_NOT_FOUND);
  });

  it("creates a draft and rejects an empty patch", async () => {
    const created = await api(app, "POST", "/api/v1/sessions", {
      body: { harness: "mock", title: "第一场" },
    });
    assert.equal(created.status, 201);
    const session = sessionOf(created.json);
    assert.equal(session.status, "draft");
    assert.equal(session.harness_locked, false);
    assert.equal(session.model, "mock-fast");
    assert.equal(session.last_seq, 1);

    const bad = await api(app, "PATCH", `/api/v1/sessions/${session.id}`, { body: {} });
    assert.equal(bad.status, 400);

    const blank = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, {
      body: { text: "  " },
    });
    assert.equal(blank.status, 400);
  });
});

describe("session flow", () => {
  let app: TestApp;
  before(async () => {
    app = await boot();
  });
  after(async () => {
    await app.close();
  });

  async function create(title: string, harness = "mock"): Promise<SessionView> {
    const res = await api(app, "POST", "/api/v1/sessions", { body: { harness, title } });
    assert.equal(res.status, 201);
    return sessionOf(res.json);
  }

  it("locks the harness once native context exists, not on send", async () => {
    const session = await create("锁定");
    const sent = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, {
      body: { text: "你好 [notool]" },
    });
    assert.equal(sent.status, 202);
    // BUG-A3-4：发送那一刻不锁，首轮失败的会话还得能换执行器；
    // 拿到原生 ID / 轮次成功才锁（下面 waitIdle 之后验）。202 的快照
    // 在拉起适配器之前取，所以这里必然是 running + 未锁定。
    assert.equal(sessionOf(sent.json).status, "running");
    assert.equal(sessionOf(sent.json).harness_locked, false);

    const locked = await api(app, "PATCH", `/api/v1/sessions/${session.id}`, {
      body: { harness: "mock" },
    });
    assert.equal(locked.status, 409);
    assert.equal(errorCode(locked.json), ERROR_CODES.SESSION_BUSY);

    await waitIdle(app, session.id);

    const stillLocked = await api(app, "PATCH", `/api/v1/sessions/${session.id}`, {
      body: { harness: "other" },
    });
    assert.equal(stillLocked.status, 409);
    assert.equal(errorCode(stillLocked.json), ERROR_CODES.SESSION_HARNESS_LOCKED);

    const renamed = await api(app, "PATCH", `/api/v1/sessions/${session.id}`, {
      body: { title: "改名" },
    });
    assert.equal(renamed.status, 200);
    assert.equal(sessionOf(renamed.json).title, "改名");
  });

  it("queues a second message while busy (D3), hard-rejects only on request, and cancels a slow turn", async () => {
    const session = await create("忙");
    const first = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, {
      body: { text: "慢一点 [slow]" },
    });
    assert.equal(first.status, 202);

    // D3：忙不再硬拒，进队列；取消后队列留着不自动续发。
    const second = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, {
      body: { text: "再来" },
    });
    assert.equal(second.status, 202);
    assert.equal((second.json as { queued: boolean }).queued, true);
    const refused = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, {
      body: { text: "别排队", queue: false },
    });
    assert.equal(refused.status, 409);
    assert.equal(errorCode(refused.json), ERROR_CODES.SESSION_BUSY);

    const cancelled = await api(app, "POST", `/api/v1/sessions/${session.id}/cancel`, { body: {} });
    assert.equal(cancelled.status, 202);
    await waitIdle(app, session.id);

    const again = await api(app, "POST", `/api/v1/sessions/${session.id}/cancel`, { body: {} });
    assert.equal(again.status, 409);
    assert.equal(errorCode(again.json), ERROR_CODES.SESSION_NOT_RUNNING);

    const events = await api(app, "GET", `/api/v1/events?session_id=${session.id}&limit=100`);
    const types = (events.json as { events: { type: string; data: Record<string, unknown> }[] }).events;
    const completed = types.find((event) => event.type === "turn.completed");
    assert.equal((completed!.data as { status: string }).status, "cancelled");
  });

  it("streams text, a tool call and usage, then completes", async () => {
    const session = await create("正常");
    await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, {
      body: { text: "写个摘要" },
    });
    await waitIdle(app, session.id);

    const page = await api(app, "GET", `/api/v1/events?session_id=${session.id}&after_seq=0`);
    const body = page.json as {
      events: { type: string; seq: number; data: Record<string, unknown> }[];
      has_more: boolean;
      head_seq: number;
    };
    const types = body.events.map((event) => event.type);
    assert.ok(types.includes("item.text.delta"));
    assert.ok(types.includes("item.reasoning.delta"));
    assert.ok(types.includes("item.tool_call"));
    assert.ok(types.includes("item.tool_result"));
    assert.ok(types.includes("usage"));
    assert.ok(types.includes("harness.session"));
    const completed = body.events.find((event) => event.type === "turn.completed");
    assert.equal((completed!.data as { status: string }).status, "succeeded");

    const view = sessionOf((await api(app, "GET", `/api/v1/sessions/${session.id}`)).json);
    assert.equal(view.status, "idle");
    assert.ok(view.harness_session_id?.startsWith("mock-"));
    assert.equal(view.last_seq > 0, true);
  });

  it("fails a turn on [fail] without taking the server down", async () => {
    const session = await create("失败");
    await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, {
      body: { text: "炸 [fail]" },
    });
    await waitIdle(app, session.id);
    const view = sessionOf((await api(app, "GET", `/api/v1/sessions/${session.id}`)).json);
    assert.equal(view.status, "error");

    const page = await api(app, "GET", `/api/v1/events?session_id=${session.id}`);
    const completed = (
      page.json as { events: { type: string; data: { status?: string; error?: { code: string } } }[] }
    ).events.find((event) => event.type === "turn.completed");
    assert.equal(completed!.data.status, "failed");
    assert.equal(completed!.data.error!.code, ERROR_CODES.HARNESS_EXEC_FAILED);

    const health = await api(app, "GET", "/api/v1/health");
    assert.equal(health.status, 200);
  });

  it("lists sessions across harnesses with every field", async () => {
    const res = await api(app, "GET", "/api/v1/sessions");
    const sessions = (res.json as { sessions: SessionView[] }).sessions;
    assert.ok(sessions.length >= 2);
    const expected = [
      "id",
      "kind",
      "title",
      "harness",
      "harness_locked",
      "harness_session_id",
      "harness_slot",
      "harness_profile",
      "model",
      "effort",
      "permission_mode",
      "workspace_path",
      "status",
      "adapter_protocol_version",
      "created_at",
      "updated_at",
      "last_seq",
      // CT0：会话视图追加 mission_id（普通会话为 null）。
      "mission_id",
      // 第七阶段线一：项目引用和归档时刻。
      "project_id",
      "archived_at",
    ];
    for (const session of sessions) {
      assert.deepEqual(Object.keys(session).sort(), [...expected].sort());
    }
    const times = sessions.map((session) => session.updated_at);
    assert.deepEqual(times, [...times].sort().reverse());
  });

  it("rejects a concurrent postMessage while a slow turn starts", async () => {
    const session = await create("并发");
    const [a, b] = await Promise.allSettled([
      app.runtime.postMessage(session.id, "第一轮 [slow]"),
      app.runtime.postMessage(session.id, "第二轮 [slow]"),
    ]);
    const fulfilled = [a, b].filter((r) => r.status === "fulfilled");
    const rejected = [a, b].filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    const reason = (rejected[0] as PromiseRejectedResult).reason as { code?: string };
    assert.equal(reason.code, ERROR_CODES.SESSION_BUSY);

    const turnId = (fulfilled[0] as PromiseFulfilledResult<{ turn_id: string }>).value.turn_id;
    await app.runtime.cancel(session.id);
    await waitIdle(app, session.id);

    const latest = app.store.latestTurn(session.id);
    assert.equal(latest?.id, turnId);

    const third = await app.runtime.postMessage(session.id, "第三轮 [notool]");
    assert.ok(third.turn_id);
    await waitIdle(app, session.id);
  });
});

async function waitIdle(app: TestApp, id: string): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const res = await api(app, "GET", `/api/v1/sessions/${id}`);
    const status = sessionOf(res.json).status;
    if (status !== "running") return;
    if (Date.now() > deadline) throw new Error("轮次没结束");
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}
