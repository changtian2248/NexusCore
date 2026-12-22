// CT1-BE-02a：使命生命周期 / 契约版本 / 事件分页 / mission.event WS 的集成测试。
// 真实 HTTP/WS + 临时 dataDir；team / mission / 记忆自动化三个后台 worker 全部关闭：
// 本文件手动驱动生命周期，后台 worker 抢先建周期/消费 trigger 会让 wake 撞 409（慢机器上必现）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { missionDetailSchema, wakeMissionResponseSchema } from "@nexuscore/contracts";
import { WebSocket } from "ws";
import { createApp, type AppHandle } from "../src/app.js";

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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Booted {
  app: AppHandle;
  base: string;
  wsBase: string;
  dir: string;
  clock: string;
}

/** 可控时钟：每个用例独立 app + 独立 clock。 */
async function bootMissions(): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-mission-"));
  roots.push(dir);
  const clock = "2026-01-01T00:00:00.000Z";
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    // A1：主控没配置时周期失败得很快，worker 开着会抢在断言前消费 trigger。本文件测生命周期，不测 worker。
    // D17：记忆自动化 worker 同理关掉，三个后台 worker 全部关闭（见文件头）。
    {
      teams: { startWorker: false },
      missions: { startWorker: false, service: { now: () => clock } },
      nxmAutomation: { startWorker: false },
    },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return {
    app,
    base: `http://127.0.0.1:${address.port}`,
    wsBase: `ws://127.0.0.1:${address.port}`,
    dir,
    clock,
  };
}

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

function contract(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "使命 A",
    purpose: "验证 CT1 生命周期",
    objective: "跑通创建→启动→暂停→归档",
    deadline: null,
    review_interval: null,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "strict_supervision",
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
    ...overrides,
  };
}

async function createMission(b: Booted, overrides: Record<string, unknown> = {}): Promise<Json> {
  const res = await api(b, "POST", "/api/v1/missions", { body: contract(overrides) });
  assert.equal(res.status, 201);
  return res.json;
}

async function eventTypes(b: Booted, id: string): Promise<string[]> {
  const res = await api(b, "GET", `/api/v1/missions/${id}/events?after_seq=0&limit=500`);
  assert.equal(res.status, 200);
  return (res.json.events as Json[]).map((event) => event.type as string);
}

describe("CT1 使命生命周期（MissionService + 路由 + mission.event）", () => {
  it("创建：201 + detail 结构 + lead agent + revisions/policy v1 + mission.created", async () => {
    const b = await bootMissions();
    try {
      const detail = await createMission(b);
      const parsed = missionDetailSchema.parse(detail);
      assert.equal(parsed.mission.status, "draft");
      assert.equal(parsed.mission.current_version, 1);
      assert.equal(parsed.mission.title, "使命 A");
      assert.equal(parsed.mission.contract.purpose, "验证 CT1 生命周期");
      assert.equal(parsed.mission.owner_id, "owner");
      assert.equal(parsed.agents.length, 1);
      assert.equal(parsed.agents[0]?.role, "lead");
      assert.equal(parsed.agents[0]?.name, "主 Agent");
      assert.equal(parsed.mission.lead_agent_id, parsed.agents[0]?.id);
      assert.deepEqual(parsed.schedules, []);
      assert.equal(parsed.active_cycle, null);
      assert.equal(parsed.latest_cycle, null);

      const id = parsed.mission.id;
      const revisions = b.app.store.listMissionRevisions(id);
      assert.equal(revisions.length, 1);
      assert.equal(revisions[0]?.version, 1);
      assert.equal(revisions[0]?.change_summary, "初始契约");
      const policies = b.app.store.listPolicyRevisions(id);
      assert.equal(policies.length, 1);
      assert.equal(policies[0]?.version, 1);
      assert.equal(policies[0]?.created_by, "user");

      const types = await eventTypes(b, id);
      assert.ok(types.includes("mission.created"));
    } finally {
      await b.app.close();
    }
  });

  it("列表与过滤：全部 / status / limit / 非法 query 400 / 无 token 401", async () => {
    const b = await bootMissions();
    try {
      const draft = await createMission(b, { title: "草稿使命" });
      const second = await createMission(b, { title: "待命使命" });
      const started = await api(b, "POST", `/api/v1/missions/${second.mission.id}/start`, { body: {} });
      assert.equal(started.status, 200);

      const all = await api(b, "GET", "/api/v1/missions");
      assert.equal(all.status, 200);
      assert.equal(all.json.missions.length, 2);

      const onlyDraft = await api(b, "GET", "/api/v1/missions?status=draft");
      assert.equal(onlyDraft.status, 200);
      assert.equal(onlyDraft.json.missions.length, 1);
      assert.equal(onlyDraft.json.missions[0].id, draft.mission.id);

      const limited = await api(b, "GET", "/api/v1/missions?limit=1");
      assert.equal(limited.status, 200);
      assert.equal(limited.json.missions.length, 1);

      const badStatus = await api(b, "GET", "/api/v1/missions?status=nope");
      assert.equal(badStatus.status, 400);
      assert.equal(codeOf(badStatus.json), "NXC-VALIDATION-INVALID_REQUEST");
      const badLimit = await api(b, "GET", "/api/v1/missions?limit=0");
      assert.equal(badLimit.status, 400);

      const noToken = await api(b, "GET", "/api/v1/missions", { token: null });
      assert.equal(noToken.status, 401);
      assert.equal(codeOf(noToken.json), "NXC-AUTH-UNAUTHORIZED");
    } finally {
      await b.app.close();
    }
  });

  it("PATCH 契约：版本 +1 / revision 追加 / contract_updated / 冲突 409 / 非法 400 / 未知 404", async () => {
    const b = await bootMissions();
    try {
      const detail = await createMission(b);
      const id = detail.mission.id as string;
      const patched = await api(b, "PATCH", `/api/v1/missions/${id}/contract`, {
        body: { base_version: 1, contract: contract({ title: "使命 A2" }) },
      });
      assert.equal(patched.status, 200);
      const parsed = missionDetailSchema.parse(patched.json);
      assert.equal(parsed.mission.current_version, 2);
      assert.equal(parsed.mission.title, "使命 A2");
      assert.equal(b.app.store.listMissionRevisions(id).length, 2);
      assert.ok((await eventTypes(b, id)).includes("mission.contract_updated"));

      const conflict = await api(b, "PATCH", `/api/v1/missions/${id}/contract`, {
        body: { base_version: 1, contract: contract({ title: "再改" }) },
      });
      assert.equal(conflict.status, 409);
      assert.equal(codeOf(conflict.json), "NXC-MISSION-VERSION_CONFLICT");

      const invalid = await api(b, "PATCH", `/api/v1/missions/${id}/contract`, {
        body: {
          base_version: 2,
          contract: { title: "缺 purpose", objective: "x", deadline: null, review_interval: null },
        },
      });
      assert.equal(invalid.status, 400);

      const missing = await api(b, "PATCH", "/api/v1/missions/nope/contract", {
        body: { base_version: 1, contract: contract() },
      });
      assert.equal(missing.status, 404);
      assert.equal(codeOf(missing.json), "NXC-MISSION-NOT_FOUND");
    } finally {
      await b.app.close();
    }
  });

  it("PATCH 契约触发 policy 追加；未改预设不追加", async () => {
    const b = await bootMissions();
    try {
      const detail = await createMission(b);
      const id = detail.mission.id as string;
      const patched = await api(b, "PATCH", `/api/v1/missions/${id}/contract`, {
        body: {
          base_version: 1,
          contract: contract({ decision_authority: "collaborative_delegation" }),
        },
      });
      assert.equal(patched.status, 200);
      const policies = b.app.store.listPolicyRevisions(id);
      assert.equal(policies.length, 2);
      const latest = policies[1];
      assert.equal(latest?.version, 2);
      const config = JSON.parse(latest?.config_json ?? "{}") as Record<string, unknown>;
      assert.equal(config["decision_authority"], "collaborative_delegation");
      assert.equal(config["behavior_tendency"], "faithful_executor");
      assert.equal(config["resource_strategy"], "lean");
      assert.deepEqual(config["overrides"], {});
      assert.ok((await eventTypes(b, id)).includes("policy.updated"));

      // 另一条使命：只改标题，不动预设 → policy 不追加。
      const other = await createMission(b, { title: "使命 B" });
      const otherId = other.mission.id as string;
      const unchanged = await api(b, "PATCH", `/api/v1/missions/${otherId}/contract`, {
        body: { base_version: 1, contract: contract({ title: "使命 B2" }) },
      });
      assert.equal(unchanged.status, 200);
      assert.equal(b.app.store.listPolicyRevisions(otherId).length, 1);
    } finally {
      await b.app.close();
    }
  });

  it("start：draft → ready + 初始 trigger + wake schedule + mission.started；再次 start 409", async () => {
    const b = await bootMissions();
    try {
      const detail = await createMission(b);
      const id = detail.mission.id as string;
      const started = await api(b, "POST", `/api/v1/missions/${id}/start`, { body: {} });
      assert.equal(started.status, 200);
      const parsed = missionDetailSchema.parse(started.json);
      assert.equal(parsed.mission.status, "ready");
      assert.ok((await eventTypes(b, id)).includes("mission.started"));

      const pending = b.app.store.listTriggerEvents(id, { status: "pending" });
      assert.equal(pending.length, 1);
      assert.equal(pending[0]?.kind, "manual");
      assert.equal(pending[0]?.source, "mission.start");
      assert.equal(pending[0]?.dedupe_key, `start:${id}:v1`);

      // wake_policy 默认 agent_decides → 创建一条 active wake schedule。
      assert.equal(parsed.schedules.length, 1);
      assert.equal(parsed.schedules[0]?.kind, "wake");
      assert.equal(parsed.schedules[0]?.status, "active");
      assert.equal(parsed.schedules[0]?.next_wake_at, null);

      const again = await api(b, "POST", `/api/v1/missions/${id}/start`, { body: {} });
      assert.equal(again.status, 409);
      assert.equal(codeOf(again.json), "NXC-MISSION-INVALID_STATE");
    } finally {
      await b.app.close();
    }
  });

  it("非法流转：draft 上 wake/pause/resume 409；不存在 404；归档后全部 409", async () => {
    const b = await bootMissions();
    try {
      const detail = await createMission(b);
      const id = detail.mission.id as string;
      for (const action of ["wake", "pause", "resume"]) {
        const res = await api(b, "POST", `/api/v1/missions/${id}/${action}`, { body: {} });
        assert.equal(res.status, 409, `${action} 应 409`);
        assert.equal(codeOf(res.json), "NXC-MISSION-INVALID_STATE");
      }

      const missing = await api(b, "GET", "/api/v1/missions/nope");
      assert.equal(missing.status, 404);
      assert.equal(codeOf(missing.json), "NXC-MISSION-NOT_FOUND");

      const stopped = await api(b, "POST", `/api/v1/missions/${id}/stop`, { body: {} });
      assert.equal(stopped.status, 200);
      assert.equal(stopped.json.mission.status, "archived");
      for (const action of ["wake", "start", "pause", "resume", "stop"]) {
        const res = await api(b, "POST", `/api/v1/missions/${id}/${action}`, { body: {} });
        assert.equal(res.status, 409, `归档后 ${action} 应 409`);
      }
      // 只读仍可读。
      const readable = await api(b, "GET", `/api/v1/missions/${id}`);
      assert.equal(readable.status, 200);
      const events = await api(b, "GET", `/api/v1/missions/${id}/events`);
      assert.equal(events.status, 200);
    } finally {
      await b.app.close();
    }
  });

  it("wake：202 + trigger；同 client_request_id 幂等返回同一 trigger", async () => {
    const b = await bootMissions();
    try {
      const detail = await createMission(b);
      const id = detail.mission.id as string;
      assert.equal((await api(b, "POST", `/api/v1/missions/${id}/start`, { body: {} })).status, 200);

      const first = await api(b, "POST", `/api/v1/missions/${id}/wake`, {
        body: { reason: "手动唤醒", client_request_id: "req-1" },
      });
      assert.equal(first.status, 202);
      const parsed = wakeMissionResponseSchema.parse(first.json);
      assert.equal(parsed.trigger.kind, "manual");
      assert.equal(parsed.trigger.source, "api.wake");
      assert.equal(parsed.trigger.status, "pending");

      const second = await api(b, "POST", `/api/v1/missions/${id}/wake`, {
        body: { reason: "手动唤醒", client_request_id: "req-1" },
      });
      assert.equal(second.status, 202);
      assert.equal(second.json.trigger.id, parsed.trigger.id);
      const pendingWake = b.app.store
        .listTriggerEvents(id, { status: "pending" })
        .filter((trigger) => trigger.source === "api.wake");
      assert.equal(pendingWake.length, 1);
      assert.ok((await eventTypes(b, id)).includes("wake.triggered"));
    } finally {
      await b.app.close();
    }
  });

  it("pause / resume：状态流转 + 取消活动周期（cycle.cancelled）", async () => {
    const b = await bootMissions();
    try {
      const detail = await createMission(b);
      const id = detail.mission.id as string;
      assert.equal((await api(b, "POST", `/api/v1/missions/${id}/start`, { body: {} })).status, 200);

      const paused = await api(b, "POST", `/api/v1/missions/${id}/pause`, { body: { reason: "人工暂停" } });
      assert.equal(paused.status, 200);
      assert.equal(paused.json.mission.status, "paused");
      assert.ok((await eventTypes(b, id)).includes("mission.paused"));

      assert.equal((await api(b, "POST", `/api/v1/missions/${id}/wake`, { body: {} })).status, 409);
      assert.equal((await api(b, "POST", `/api/v1/missions/${id}/start`, { body: {} })).status, 409);

      const resumed = await api(b, "POST", `/api/v1/missions/${id}/resume`, { body: {} });
      assert.equal(resumed.status, 200);
      assert.equal(resumed.json.mission.status, "ready");
      assert.ok((await eventTypes(b, id)).includes("mission.resumed"));
      assert.equal((await api(b, "POST", `/api/v1/missions/${id}/resume`, { body: {} })).status, 409);

      // 直接布置一条 running 周期 + mission=running，验证 pause 取消周期并清租约。
      b.app.store.updateMission(id, { status: "running", updated_at: b.clock });
      b.app.store.insertMissionCycle({
        id: "cycle-1",
        mission_id: id,
        cycle_no: 1,
        trigger_kind: "manual",
        trigger_event_id: null,
        status: "running",
        summary: null,
        checkpoint_json: null,
        lease_owner: "test-owner",
        lease_expires_at: "2026-01-01T01:00:00.000Z",
        started_at: b.clock,
        ended_at: null,
        created_at: b.clock,
      });
      const pausedAgain = await api(b, "POST", `/api/v1/missions/${id}/pause`, { body: {} });
      assert.equal(pausedAgain.status, 200);
      assert.equal(pausedAgain.json.mission.status, "paused");
      const cycle = b.app.store.getMissionCycle("cycle-1");
      assert.equal(cycle?.status, "cancelled");
      assert.equal(cycle?.lease_owner, null);
      assert.equal(cycle?.lease_expires_at, null);
      assert.ok(cycle?.ended_at !== null);
      assert.ok((await eventTypes(b, id)).includes("cycle.cancelled"));
    } finally {
      await b.app.close();
    }
  });

  it("stop：→ archived，schedules cancelled，pending trigger skipped + wake.skipped，stopped/archived 事件", async () => {
    const b = await bootMissions();
    try {
      const detail = await createMission(b);
      const id = detail.mission.id as string;
      assert.equal((await api(b, "POST", `/api/v1/missions/${id}/start`, { body: {} })).status, 200);
      assert.equal((await api(b, "POST", `/api/v1/missions/${id}/wake`, { body: {} })).status, 202);

      const stopped = await api(b, "POST", `/api/v1/missions/${id}/stop`, { body: { reason: "收工" } });
      assert.equal(stopped.status, 200);
      const parsed = missionDetailSchema.parse(stopped.json);
      assert.equal(parsed.mission.status, "archived");
      assert.ok(parsed.mission.archived_at !== null);
      assert.ok(parsed.schedules.every((schedule) => schedule.status === "cancelled"));
      assert.equal(b.app.store.listTriggerEvents(id, { status: "pending" }).length, 0);
      assert.equal(b.app.store.listTriggerEvents(id, { status: "skipped" }).length, 2);

      const types = await eventTypes(b, id);
      assert.ok(types.includes("wake.skipped"));
      assert.ok(types.includes("mission.stopped"));
      assert.ok(types.includes("mission.archived"));

      const readable = await api(b, "GET", `/api/v1/missions/${id}`);
      assert.equal(readable.status, 200);
      for (const action of ["wake", "start", "pause", "stop"]) {
        const res = await api(b, "POST", `/api/v1/missions/${id}/${action}`, { body: {} });
        assert.equal(res.status, 409, `归档后 ${action} 应 409`);
      }
    } finally {
      await b.app.close();
    }
  });

  it("events 分页：after_seq / limit / has_more / head_seq / last_seq", async () => {
    const b = await bootMissions();
    try {
      const detail = await createMission(b);
      const id = detail.mission.id as string;
      for (const n of [1, 2, 3]) {
        b.app.missions.appendEvent(id, "wake.skipped", { trigger_id: `t-${n}`, reason: "test" });
      }

      const first = await api(b, "GET", `/api/v1/missions/${id}/events?after_seq=0&limit=2`);
      assert.equal(first.status, 200);
      assert.equal(first.json.events.length, 2);
      assert.equal(first.json.has_more, true);
      assert.ok(first.json.head_seq >= first.json.last_seq);
      assert.equal(first.json.last_seq, first.json.events[1].seq);

      const second = await api(
        b,
        "GET",
        `/api/v1/missions/${id}/events?after_seq=${first.json.last_seq}&limit=2`,
      );
      assert.equal(second.status, 200);
      assert.equal(second.json.events.length, 2);
      assert.ok(second.json.events[0].seq > first.json.last_seq);

      const beyond = await api(
        b,
        "GET",
        `/api/v1/missions/${id}/events?after_seq=${second.json.head_seq}&limit=2`,
      );
      assert.equal(beyond.status, 200);
      assert.deepEqual(beyond.json.events, []);
      assert.equal(beyond.json.last_seq, beyond.json.head_seq);

      const bad = await api(b, "GET", `/api/v1/missions/${id}/events?limit=0`);
      assert.equal(bad.status, 400);
    } finally {
      await b.app.close();
    }
  });

  it("WS：创建使命后收到 mission.event 广播", async () => {
    const b = await bootMissions();
    const ws = new WebSocket(`${b.wsBase}/ws?token=${TOKEN}`);
    try {
      const messages: Json[] = [];
      await new Promise<void>((resolve, reject) => {
        ws.on("message", (data) => {
          const parsed = JSON.parse(String(data)) as Json;
          messages.push(parsed);
          if (parsed.type === "ready") resolve();
        });
        ws.on("error", reject);
      });

      const detail = await createMission(b);
      const deadline = Date.now() + 3000;
      let received: Json | undefined;
      while (Date.now() < deadline) {
        received = messages.find(
          (message) => message.type === "mission.event" && message.event?.type === "mission.created",
        );
        if (received !== undefined) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(received !== undefined, "应收到 mission.event / mission.created");
      assert.equal(received.event.mission_id, detail.mission.id);
    } finally {
      ws.close();
      await b.app.close();
    }
  });

  it("权限：使命路由无 token 一律 401", async () => {
    const b = await bootMissions();
    try {
      const list = await api(b, "GET", "/api/v1/missions", { token: null });
      assert.equal(list.status, 401);
      assert.equal(codeOf(list.json), "NXC-AUTH-UNAUTHORIZED");

      const created = await api(b, "POST", "/api/v1/missions", { body: contract(), token: null });
      assert.equal(created.status, 401);
      assert.equal(codeOf(created.json), "NXC-AUTH-UNAUTHORIZED");
    } finally {
      await b.app.close();
    }
  });
});
