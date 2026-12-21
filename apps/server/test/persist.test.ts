import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES } from "@nexuscore/contracts";
import { createApp } from "../src/app.js";
import { Store } from "../src/db.js";
import { api, boot, errorCode, sessionOf, type TestApp } from "./support.js";

describe("persistence and recovery", () => {
  const apps: TestApp[] = [];
  after(async () => {
    for (const app of apps) await app.close();
  });

  it("keeps sessions and events across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nexuscore-persist-"));
    const env = {
      ...process.env,
      NEXUSCORE_DATA_DIR: dir,
      NEXUSCORE_PORT: "0",
      NEXUSCORE_AUTH_TOKEN: "persist-token",
    };
    const first = await createApp(env);
    const firstTest = asTest(first, dir);
    apps.push(firstTest);
    const created = await api(firstTest, "POST", "/api/v1/sessions", {
      body: { harness: "mock", title: "留下" },
    });
    const id = sessionOf(created.json).id;
    await api(firstTest, "POST", `/api/v1/sessions/${id}/messages`, {
      body: { text: "记住 [notool]" },
    });
    await waitIdle(firstTest, id);
    const before = await api(firstTest, "GET", `/api/v1/events?session_id=${id}`);
    const beforeCount = (before.json as { events: unknown[] }).events.length;
    await first.close();

    const second = await createApp(env);
    apps.push(asTest(second, dir));
    const view = sessionOf(
      (await api(asTest(second, dir), "GET", `/api/v1/sessions/${id}`)).json,
    );
    assert.equal(view.title, "留下");
    assert.equal(view.harness_locked, true);
    assert.ok(view.harness_session_id?.startsWith("mock-"));
    const afterPage = await api(asTest(second, dir), "GET", `/api/v1/events?session_id=${id}`);
    assert.equal((afterPage.json as { events: unknown[] }).events.length, beforeCount);

    const runtime = JSON.parse(readFileSync(join(dir, "runtime", "server.json"), "utf8")) as {
      token_file: string;
      api_version: string;
    };
    assert.equal(readFileSync(join(dir, "runtime", runtime.token_file), "utf8").trim(), "persist-token");
    assert.ok(!readFileSync(join(dir, "runtime", "server.json"), "utf8").includes("persist-token"), "C5：令牌不进 server.json");
    assert.equal(runtime.api_version, "1.0.0");
  });

  it("D10: a turn running when the process died comes back unknown, not interrupted", async () => {
    const app = await boot();
    apps.push(app);
    const created = await api(app, "POST", "/api/v1/sessions", {
      body: { harness: "mock", title: "崩溃" },
    });
    const session = sessionOf(created.json);
    const sent = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, {
      body: { text: "慢 [slow]" },
    });
    const turnId = (sent.json as { turn_id: string }).turn_id;
    await app.close();

    // 模拟硬崩溃：优雅关闭（B14）现在会先调 cancelAll() 回收活跃轮次，
    // 所以此处把落盘库还原回崩溃前未收尾的 running 态再重启，验 D10 恢复语义。
    const crashed = new Store(app.dir);
    crashed.db.prepare("UPDATE turns SET status = 'running', ended_at = NULL, error_json = NULL WHERE id = ?").run(turnId);
    crashed.db.prepare("DELETE FROM events WHERE session_id = ? AND type = 'turn.completed' AND turn_id = ?").run(session.id, turnId);
    crashed.db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(session.id);
    crashed.close();

    const dir = app.dir;
    const restarted = await createApp({
      ...process.env,
      NEXUSCORE_DATA_DIR: dir,
      NEXUSCORE_PORT: "0",
      NEXUSCORE_AUTH_TOKEN: "test-token",
    });
    apps.push(asTest(restarted, dir));

    const view = sessionOf(
      (await api(asTest(restarted, dir), "GET", `/api/v1/sessions/${session.id}`)).json,
    );
    assert.equal(view.status, "idle");

    const page = await api(
      asTest(restarted, dir),
      "GET",
      `/api/v1/events?session_id=${session.id}`,
    );
    const completed = (
      page.json as { events: { type: string; data: { turn_id?: string; status?: string; error?: { code: string } } }[] }
    ).events.filter((event) => event.type === "turn.completed");
    const interrupted = completed.find((event) => event.data.turn_id === turnId);
    // 崩溃时不知道工具动没动文件、计没计费。「中断」暗示我们知道它
    // 没做完，会诱导用户直接重发造成重复副作用。
    assert.equal(interrupted!.data.status, "unknown");
    assert.equal(interrupted!.data.error!.code, ERROR_CODES.SESSION_INTERRUPTED);
  });
});

function asTest(app: Awaited<ReturnType<typeof createApp>>, dir: string): TestApp {
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return { ...app, token: app.config.token, base: `http://127.0.0.1:${address.port}`, dir };
}

async function waitIdle(app: TestApp, id: string): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const status = sessionOf((await api(app, "GET", `/api/v1/sessions/${id}`)).json).status;
    if (status !== "running") return;
    if (Date.now() > deadline) throw new Error("轮次没结束");
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

void errorCode;
