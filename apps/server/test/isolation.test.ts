import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import {
  ERROR_CODES,
  NxcError,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
  type HarnessDescriptor,
} from "@nexuscore/contracts";
import { api, boot, errorCode, sessionOf, type TestApp } from "./support.js";
import { normalizeUsage } from "../src/runtime.js";

const ready: HarnessDescriptor = {
  id: "ok",
  name: "好的",
  description: "",
  installed: true,
  version: "1",
  auth_state: "configured",
  availability: "ready",
  unavailable_reason: null,
  capabilities: {
    streaming: false,
    resume: false,
    cancel: false,
    models: true,
    slots: false,
    profiles: false,
    permission_modes: [],
    efforts: [],
  },
  models: [{ id: "ok-1", label: "OK", is_default: true }],
};

function brokenDescribe(): HarnessAdapter {
  return {
    id: "broken",
    protocol_version: 1,
    describe: () => Promise.reject(new Error("元数据读不出来")),
    run: () => {
      throw new Error("不该被调用");
    },
  };
}

function wrongProtocol(): HarnessAdapter {
  return {
    id: "old",
    protocol_version: 99,
    describe: () => Promise.resolve({ ...ready, id: "old" }),
    run: () => {
      throw new Error("不该被调用");
    },
  };
}

function healthy(): HarnessAdapter {
  return {
    id: "ok",
    protocol_version: 1,
    describe: () => Promise.resolve(ready),
    run(input: AdapterRunInput): AdapterRun {
      return {
        events: (async function* () {
          yield {
            type: "usage" as const,
            data: {
              usage: {
                source: "nope" as unknown as "provider",
                final: true,
                output_tokens: 2.9,
                input_tokens: null,
                cache_read_tokens: null,
                cache_write_tokens: null,
                reasoning_tokens: null,
                total_tokens: null,
              },
            },
          };
          void input;
        })(),
        cancel: async () => undefined,
      };
    },
  };
}

function exploding(): HarnessAdapter {
  return {
    id: "boom",
    protocol_version: 1,
    describe: () =>
      Promise.resolve({
        ...ready,
        id: "boom",
        models: [{ id: "boom-1", label: "Boom", is_default: true }],
      }),
    run(): AdapterRun {
      return {
        events: (async function* () {
          yield { type: "item.text.delta" as const, data: { item_id: "x", delta: "…" } };
          throw new Error("堆栈不该出去 Error: secret at line 1");
        })(),
        cancel: async () => undefined,
      };
    },
  };
}

function coded(): HarnessAdapter {
  return {
    id: "coded",
    protocol_version: 1,
    describe: () =>
      Promise.resolve({
        ...ready,
        id: "coded",
        models: [{ id: "coded-1", label: "Coded", is_default: true }],
      }),
    run(): AdapterRun {
      return {
        events: (async function* () {
          throw new NxcError(ERROR_CODES.HARNESS_BLOCKED, "被封了", "去申诉");
        })(),
        cancel: async () => undefined,
      };
    },
  };
}

describe("adapter isolation", () => {
  const apps: TestApp[] = [];
  after(async () => {
    for (const app of apps) await app.close();
  });

  it("keeps working when one adapter fails to describe and another has the wrong protocol", async () => {
    const app = await boot([brokenDescribe(), wrongProtocol(), healthy()]);
    apps.push(app);
    const res = await api(app, "GET", "/api/v1/harnesses");
    const harnesses = (res.json as { harnesses: HarnessDescriptor[] }).harnesses;
    const byId = Object.fromEntries(harnesses.map((h) => [h.id, h]));
    assert.equal(byId["broken"]!.availability, "unsupported");
    assert.match(byId["broken"]!.unavailable_reason ?? "", /元数据/);
    assert.equal(byId["old"]!.availability, "unsupported");
    assert.match(byId["old"]!.unavailable_reason ?? "", /协议版本 99/);
    assert.equal(byId["ok"]!.availability, "unverified");

    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "ok" } });
    assert.equal(created.status, 201);

    const blocked = await api(app, "POST", "/api/v1/sessions", { body: { harness: "broken" } });
    assert.equal(blocked.status, 409);
    assert.equal(errorCode(blocked.json), ERROR_CODES.HARNESS_NOT_SUPPORTED);
  });

  it("maps a thrown error to a failed turn and never leaks the stack", async () => {
    const app = await boot([exploding(), coded()]);
    apps.push(app);

    const boom = sessionOf(
      (await api(app, "POST", "/api/v1/sessions", { body: { harness: "boom" } })).json,
    );
    await api(app, "POST", `/api/v1/sessions/${boom.id}/messages`, { body: { text: "跑" } });
    await settle(app, boom.id);
    const boomPage = await api(app, "GET", `/api/v1/events?session_id=${boom.id}`);
    const boomDone = findCompleted(boomPage.json);
    assert.equal(boomDone.status, "failed");
    assert.equal(boomDone.error!.code, ERROR_CODES.HARNESS_EXEC_FAILED);
    assert.equal(JSON.stringify(boomDone).includes("secret"), false);
    assert.equal(JSON.stringify(boomDone).includes("line 1"), false);

    const codedSession = sessionOf(
      (await api(app, "POST", "/api/v1/sessions", { body: { harness: "coded" } })).json,
    );
    await api(app, "POST", `/api/v1/sessions/${codedSession.id}/messages`, { body: { text: "跑" } });
    await settle(app, codedSession.id);
    const codedPage = await api(app, "GET", `/api/v1/events?session_id=${codedSession.id}`);
    const codedDone = findCompleted(codedPage.json);
    assert.equal(codedDone.error!.code, ERROR_CODES.HARNESS_BLOCKED);
    assert.equal(codedDone.error!.hint, "去申诉");
  });

  it("normalizes usage that is missing fields", async () => {
    const normalized = normalizeUsage({ source: "nope", final: true, output_tokens: 2.9 });
    assert.equal(normalized.source, "unknown");
    assert.equal(normalized.output_tokens, 2);
    assert.equal(normalized.input_tokens, null);
    assert.equal(normalized.cache_read_tokens, null);
    assert.equal(normalized.total_tokens, null);
    assert.equal(normalized.final, true);

    const empty = normalizeUsage(undefined);
    assert.equal(empty.source, "unknown");
    assert.equal(empty.final, false);
    assert.equal(empty.input_tokens, null);

    const app = await boot([healthy()]);
    apps.push(app);
    const session = sessionOf(
      (await api(app, "POST", "/api/v1/sessions", { body: { harness: "ok" } })).json,
    );
    await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "用量" } });
    await settle(app, session.id);
    const page = await api(app, "GET", `/api/v1/events?session_id=${session.id}`);
    const usage = (
      page.json as { events: { type: string; data: { usage: { source: string; input_tokens: number | null } } }[] }
    ).events.find((event) => event.type === "usage");
    assert.equal(usage!.data.usage.source, "unknown");
    assert.equal(usage!.data.usage.input_tokens, null);
  });
});

function findCompleted(json: unknown): { status: string; error: { code: string; hint: string | null } | null } {
  const events = (json as { events: { type: string; data: never }[] }).events;
  const found = events.find((event) => event.type === "turn.completed");
  return found!.data as { status: string; error: { code: string; hint: string | null } | null };
}

async function settle(app: TestApp, id: string): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const status = sessionOf((await api(app, "GET", `/api/v1/sessions/${id}`)).json).status;
    if (status !== "running") return;
    if (Date.now() > deadline) throw new Error("轮次没结束");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
