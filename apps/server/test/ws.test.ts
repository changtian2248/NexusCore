import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { WebSocket } from "ws";
import { api, boot, collectSocket, nextEvents, sessionOf, type TestApp } from "./support.js";

describe("websocket", () => {
  let app: TestApp;
  before(async () => {
    app = await boot();
  });
  after(async () => {
    await app.close();
  });

  it("rejects a bad token", async () => {
    const ws = new WebSocket(`${app.base.replace("http", "ws")}/ws?token=wrong&after_seq=0`);
    const code = await new Promise<number>((resolve) => {
      ws.on("unexpected-response", (_req, response) => resolve(response.statusCode ?? 0));
      ws.on("close", (closeCode) => resolve(closeCode));
    });
    assert.equal(code, 401);
  });

  it("replays, streams live, and reconnects without gaps or duplicates", async () => {
    const created = await api(app, "POST", "/api/v1/sessions", {
      body: { harness: "mock", title: "ws" },
    });
    const session = sessionOf(created.json);

    const first = await collectSocket(app, 0);
    const replayed = first.messages.filter((message) => message.type === "event");
    assert.ok(replayed.length >= 1);
    const ready = first.messages.find((message) => message.type === "ready");
    assert.equal(typeof ready!.head_seq, "number");

    const live = nextEvents(first.ws, 3);
    await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, {
      body: { text: "你好 [notool]" },
    });
    const got = await live;
    const seqs = got.map((event) => event.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
    assert.equal(new Set(seqs).size, seqs.length);
    assert.ok(seqs[0]! > ready!.head_seq!);

    await waitDone(first.ws, session.id);
    const lastSeen = maxSeq(first.messages, got);
    first.ws.close();

    const second = await collectSocket(app, lastSeen);
    const again = second.messages.filter((message) => message.type === "event").map((m) => m.event!.seq);
    assert.ok(again.every((seq) => seq > lastSeen));
    assert.equal(new Set(again).size, again.length);
    const ready2 = second.messages.find((message) => message.type === "ready");
    assert.equal(ready2!.head_seq! >= (again.at(-1) ?? lastSeen), true);
    second.ws.close();
  });

  it("answers ping and ignores anything else", async () => {
    const { ws } = await collectSocket(app, 0);
    const pong = new Promise((resolve) => {
      ws.on("message", (data) => {
        const parsed = JSON.parse(String(data)) as { type: string };
        if (parsed.type === "pong") resolve(parsed.type);
      });
    });
    ws.send(JSON.stringify({ type: "ping" }));
    ws.send(JSON.stringify({ type: "what" }));
    ws.send("not json");
    assert.equal(await pong, "pong");
    ws.close();
  });
});

function maxSeq(
  messages: { event?: { seq: number } }[],
  extra: { seq: number }[],
): number {
  return Math.max(...messages.flatMap((m) => (m.event ? [m.event.seq] : [])), ...extra.map((e) => e.seq));
}

async function waitDone(ws: WebSocket, sessionId: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("没等到 turn.completed")), 5000);
    ws.on("message", (data) => {
      const parsed = JSON.parse(String(data)) as {
        type: string;
        event?: { type: string; session_id: string };
      };
      if (
        parsed.type === "event" &&
        parsed.event?.type === "turn.completed" &&
        parsed.event.session_id === sessionId
      ) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}
