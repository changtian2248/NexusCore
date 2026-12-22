import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  ERROR_CODES,
  type AdapterEvent,
  type HarnessAdapter,
} from "@nexuscore/contracts";
import { api, boot, errorCode, sessionOf, type TestApp } from "./support.js";

/**
 * BUG-A3-1..4 回归：会话和执行器的绑定不许静默漂移。
 * 两家假适配器都声明 slots（真实四家也都声明），这正是旧代码把 DSH 槽位
 * 原样带给 codex 的条件。行为由 prompt 里的标记控制：
 * [fail] 首轮直接失败不给原生 ID，[native:X] 回原生 ID X。
 */
function fakeAdapter(id: string, efforts: string[], modes: string[]): HarnessAdapter {
  return {
    id,
    protocol_version: ADAPTER_PROTOCOL_VERSION,
    async describe() {
      return {
        id,
        name: id,
        description: "假的",
        installed: true,
        version: "0",
        auth_state: "configured" as const,
        availability: "ready" as const,
        unavailable_reason: null,
        capabilities: {
          streaming: true,
          resume: true,
          cancel: true,
          models: true,
          slots: true,
          profiles: true,
          permission_modes: modes,
          efforts,
        },
        models: [{ id: `${id}-model`, label: id, is_default: true }],
      };
    },
    run(input) {
      async function* events(): AsyncIterable<AdapterEvent> {
        if (input.text.includes("[fail]")) throw new Error("Not logged in");
        const native = /\[native:([^\]]+)\]/.exec(input.text)?.[1] ?? `${id}-native-1`;
        yield { type: "harness.session", data: { harness_session_id: native } };
        yield { type: "item.text.delta", data: { item_id: "i1", delta: "好" } };
      }
      return { events: events(), async cancel() {} };
    },
  };
}

describe("A3 会话绑定 bug", () => {
  let app: TestApp;
  before(async () => {
    app = await boot([
      fakeAdapter("alpha", ["low", "high"], ["default", "plan"]),
      fakeAdapter("beta", ["medium", "max"], ["never", "ask"]),
      // gamma 学 dsh/hermes：effort/权限空列表 = 不支持设置。
      fakeAdapter("gamma", [], []),
    ]);
  });
  after(async () => {
    await app.close();
  });

  async function waitDone(id: string): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const res = await api(app, "GET", `/api/v1/sessions/${id}`);
      if (sessionOf(res.json).status !== "running") return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("轮次没结束");
  }

  it("BUG-A3-2 草稿换家清掉槽位/Profile/effort/权限，显式非法值当场拒", async () => {
    const created = await api(app, "POST", "/api/v1/sessions", {
      body: {
        harness: "alpha",
        harness_slot: "alpha-slot-k2",
        harness_profile: "alpha-prof",
        effort: "high",
        permission_mode: "plan",
      },
    });
    const id = sessionOf(created.json).id;
    const switched = await api(app, "PATCH", `/api/v1/sessions/${id}`, {
      body: { harness: "beta" },
    });
    assert.equal(switched.status, 200);
    const view = sessionOf(switched.json);
    assert.equal(view.harness_slot, null);
    assert.equal(view.harness_profile, null);
    assert.equal(view.effort, null);
    assert.equal(view.permission_mode, null);
    assert.equal(view.model, "beta-model");

    const bad = await api(app, "PATCH", `/api/v1/sessions/${id}`, {
      body: { harness: "alpha", effort: "max" },
    });
    assert.equal(bad.status, 400);
    const good = await api(app, "PATCH", `/api/v1/sessions/${id}`, {
      body: { harness: "alpha", effort: "low", harness_slot: "alpha-slot-k1" },
    });
    assert.equal(good.status, 200);
    assert.equal(sessionOf(good.json).harness_slot, "alpha-slot-k1");

    // 空列表不许放行：切到不支持 effort/权限的家还显式带旧值，当场拒。
    const emptyEffort = await api(app, "PATCH", `/api/v1/sessions/${id}`, {
      body: { harness: "gamma", effort: "high" },
    });
    assert.equal(emptyEffort.status, 400);
    const emptyMode = await api(app, "PATCH", `/api/v1/sessions/${id}`, {
      body: { harness: "gamma", permission_mode: "plan" },
    });
    assert.equal(emptyMode.status, 400);
    const clean = await api(app, "PATCH", `/api/v1/sessions/${id}`, {
      body: { harness: "gamma" },
    });
    assert.equal(clean.status, 200);
    assert.equal(sessionOf(clean.json).effort, null);
    assert.equal(sessionOf(clean.json).permission_mode, null);
  });

  it("BUG-A3-4 首轮失败没拿到原生 ID，会话还能换执行器", async () => {
    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "alpha" } });
    const id = sessionOf(created.json).id;
    await api(app, "POST", `/api/v1/sessions/${id}/messages`, { body: { text: "hi [fail]" } });
    await waitDone(id);
    const after1 = sessionOf((await api(app, "GET", `/api/v1/sessions/${id}`)).json);
    assert.equal(after1.harness_locked, false);
    const switched = await api(app, "PATCH", `/api/v1/sessions/${id}`, {
      body: { harness: "beta" },
    });
    assert.equal(switched.status, 200);
    assert.equal(sessionOf(switched.json).harness, "beta");
  });

  it("BUG-A3-3 有原生会话后改槽位/Profile 被拒，同值和改标题不受影响", async () => {
    const created = await api(app, "POST", "/api/v1/sessions", {
      body: { harness: "alpha", harness_slot: "k1" },
    });
    const id = sessionOf(created.json).id;
    await api(app, "POST", `/api/v1/sessions/${id}/messages`, { body: { text: "hi" } });
    await waitDone(id);
    const slot = await api(app, "PATCH", `/api/v1/sessions/${id}`, {
      body: { harness_slot: "k2" },
    });
    assert.equal(slot.status, 409);
    assert.equal(errorCode(slot.json), ERROR_CODES.SESSION_HARNESS_LOCKED);
    const same = await api(app, "PATCH", `/api/v1/sessions/${id}`, {
      body: { harness_slot: "k1", title: "还行" },
    });
    assert.equal(same.status, 200);
  });

  it("BUG-A3-1 原生 ID 被换时发降级警告，旧 ID 留在事件史里", async () => {
    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "alpha" } });
    const id = sessionOf(created.json).id;
    await api(app, "POST", `/api/v1/sessions/${id}/messages`, {
      body: { text: "一 [native:old-123]" },
    });
    await waitDone(id);
    await api(app, "POST", `/api/v1/sessions/${id}/messages`, {
      body: { text: "二 [native:new-456]" },
    });
    await waitDone(id);
    const events = (
      (await api(app, "GET", `/api/v1/events?session_id=${id}&limit=100`)).json as {
        events: { type: string; data: Record<string, unknown> }[];
      }
    ).events;
    const warning = events.find(
      (e) => e.type === "adapter.warning" && e.data["code"] === "NATIVE_SESSION_REPLACED",
    );
    assert.ok(warning, "应该有降级警告");
    assert.match(String(warning.data["message"]), /old-123/);
    assert.match(String(warning.data["message"]), /new-456/);
    const view = sessionOf((await api(app, "GET", `/api/v1/sessions/${id}`)).json);
    assert.equal(view.harness_session_id, "new-456");
    assert.equal(view.harness_locked, true);
  });
});
