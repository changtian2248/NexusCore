// CT1-BE-02c：CT1 验收测试（T01 / T02 / T03 / T15）。
// 真实 HTTP + 临时 dataDir + 注入时钟；mission/team worker 定时器关闭，手动 tick()。
// 规格：docs/CT1_SPEC.md §6.1 第三项；断言按工单逐条落地，不放宽。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { createApp, type AppHandle } from "../src/app.js";

const TOKEN = "test-token";
const apps: AppHandle[] = [];
const roots: string[] = [];

after(async () => {
  for (const app of apps) {
    try {
      await app.close();
    } catch {
      // 已关闭的 app 忽略。
    }
  }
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

// ── 可控时钟（每个用例开头重置）──────────────────────────────────────
let clockMs = Date.parse("2026-12-19T00:00:00.000Z");
const now = (): string => new Date(clockMs).toISOString();
const advance = (ms: number): void => {
  clockMs += ms;
};

beforeEach(() => {
  clockMs = Date.parse("2026-12-19T00:00:00.000Z");
});

interface Booted {
  app: AppHandle;
  base: string;
  dir: string;
}

/** 打开一个 app；传 dataDir 则复用同一目录（模拟重启）。 */
async function openApp(dataDir?: string): Promise<Booted> {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "nexuscore-mission-acceptance-"));
  if (dataDir === undefined) roots.push(dir);
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false, service: { now }, worker: { now, leaseMs: 60_000 } },
      ct4: { cycleExecutor: "stub" },
    },
  );
  apps.push(app);
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return { app, base: `http://127.0.0.1:${address.port}`, dir };
}

async function api(
  b: Booted,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(`${b.base}${path}`, init);
  return { status: response.status, json: (await response.json()) as Json };
}

/** 合法契约：默认 interval 60s 唤醒。 */
function missionBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "验收使命",
    purpose: "验证 CT1 验收用例",
    objective: "跑通 T01/T02/T03/T15",
    deadline: null,
    review_interval: null,
    wake_policy: {
      mode: "interval",
      min_cooldown_seconds: 0,
      max_next_wake_days: 30,
      timezone: "UTC",
      interval_seconds: 60,
    },
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "collaborative_delegation",
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
    ...overrides,
  };
}

async function createStarted(b: Booted): Promise<string> {
  const created = await api(b, "POST", "/api/v1/missions", missionBody());
  assert.equal(created.status, 201);
  const id = created.json.mission.id as string;
  const started = await api(b, "POST", `/api/v1/missions/${id}/start`, {});
  assert.equal(started.status, 200);
  assert.equal(started.json.mission.status, "ready");
  return id;
}

/** 经 HTTP 取全部事件（limit 上限 500）。 */
async function eventsVia(b: Booted, id: string): Promise<Json[]> {
  const res = await api(b, "GET", `/api/v1/missions/${id}/events?limit=500`);
  assert.equal(res.status, 200);
  return res.json.events as Json[];
}

function countEvents(events: Json[], type: string, predicate?: (data: Json) => boolean): number {
  return events.filter((e) => e.type === type && (predicate === undefined || predicate(e.data))).length;
}

function codeOf(json: Json): string {
  return json?.error?.code as string;
}

describe("CT1 验收（T01 / T02 / T03 / T15）", () => {
  it("T01 普通会话列表不出现使命内部会话；使命独立恢复", async () => {
    const b1 = await openApp();
    const created = await api(b1, "POST", "/api/v1/missions", missionBody());
    assert.equal(created.status, 201);
    const missionId = created.json.mission.id as string;
    const started = await api(b1, "POST", `/api/v1/missions/${missionId}/start`, {});
    assert.equal(started.status, 200);
    assert.equal(started.json.mission.status, "ready");

    await b1.app.runtime.createSession({ harness: "mock", title: "普通会话" });
    await b1.app.runtime.createSession({ harness: "mock", title: "使命内部会话" }, { missionId });

    const plain = await api(b1, "GET", "/api/v1/sessions");
    assert.equal(plain.status, 200);
    const plainTitles = (plain.json.sessions as Json[]).map((s) => s.title as string);
    assert.ok(plainTitles.includes("普通会话"));
    assert.ok(!plainTitles.includes("使命内部会话"), "普通列表不应含使命内部会话");

    const all = await api(b1, "GET", "/api/v1/sessions?include_mission=1");
    assert.equal(all.status, 200);
    const allTitles = (all.json.sessions as Json[]).map((s) => s.title as string);
    assert.ok(allTitles.includes("普通会话"));
    assert.ok(allTitles.includes("使命内部会话"), "include_mission=1 应含使命内部会话");

    assert.equal(b1.app.store.listMissionSessions(missionId).length, 1);

    // 模拟重启：同一 dataDir 重新 createApp。
    await b1.app.close();
    const b2 = await openApp(b1.dir);

    const detail = await api(b2, "GET", `/api/v1/missions/${missionId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.mission.status, "ready");
    assert.equal(detail.json.mission.contract.title, "验收使命");

    const events = await eventsVia(b2, missionId);
    const types = events.map((e) => e.type as string);
    assert.ok(types.includes("mission.created"));
    assert.ok(types.includes("mission.started"));

    const plain2 = await api(b2, "GET", "/api/v1/sessions");
    const plain2Titles = (plain2.json.sessions as Json[]).map((s) => s.title as string);
    assert.ok(!plain2Titles.includes("使命内部会话"), "重启后普通列表仍不应含使命内部会话");
    const all2 = await api(b2, "GET", "/api/v1/sessions?include_mission=1");
    const all2Titles = (all2.json.sessions as Json[]).map((s) => s.title as string);
    assert.ok(all2Titles.includes("使命内部会话"), "重启后 include_mission=1 仍应含使命内部会话");
  });

  it("T02 定时到期与重复触发只产生一个主控周期", async () => {
    const b = await openApp();
    const id = await createStarted(b);

    await b.app.missionWorker.tick();
    const afterFirst = b.app.store.listMissionCycles(id) as unknown as Json[];
    assert.equal(afterFirst.length, 1);
    assert.equal(afterFirst[0]!.status, "completed");
    const detail1 = await api(b, "GET", `/api/v1/missions/${id}`);
    assert.equal(detail1.json.mission.status, "sleeping");
    assert.equal(detail1.json.mission.next_wake_at, new Date(clockMs + 60_000).toISOString());

    // 同一时刻连续三次 tick：只新增 1 条周期。
    advance(60_000);
    await b.app.missionWorker.tick();
    await b.app.missionWorker.tick();
    await b.app.missionWorker.tick();

    const cycles = b.app.store.listMissionCycles(id) as unknown as Json[];
    assert.equal(cycles.length, 2);
    assert.equal(cycles[1]!.cycle_no, 2);
    assert.equal(cycles[1]!.status, "completed");

    const triggers = b.app.store.listTriggerEvents(id) as unknown as Json[];
    const fromSchedule = triggers.filter((t) => t.source === "schedule");
    assert.equal(fromSchedule.length, 1);
    assert.equal(fromSchedule[0]!.status, "processed");

    const events = await eventsVia(b, id);
    assert.equal(countEvents(events, "wake.triggered", (d) => d.source === "schedule"), 1);
    assert.equal(countEvents(events, "cycle.completed"), 2);

    // 不推进时钟再 tick：周期数不变。
    await b.app.missionWorker.tick();
    assert.equal(b.app.store.listMissionCycles(id).length, 2);

    // 重复 wake（同一 client_request_id）返回同一 trigger；tick 后只 +1 个周期。
    const w1 = await api(b, "POST", `/api/v1/missions/${id}/wake`, { client_request_id: "req-1" });
    assert.equal(w1.status, 202);
    const w2 = await api(b, "POST", `/api/v1/missions/${id}/wake`, { client_request_id: "req-1" });
    assert.equal(w2.status, 202);
    assert.equal(w1.json.trigger.id, w2.json.trigger.id);

    await b.app.missionWorker.tick();
    assert.equal(b.app.store.listMissionCycles(id).length, 3);
  });

  it("T03 崩溃重启与错过定时从检查点恢复，不重复已完成周期", async () => {
    const b1 = await openApp();
    const id = await createStarted(b1);
    await b1.app.missionWorker.tick();
    const first = b1.app.store.listMissionCycles(id) as unknown as Json[];
    assert.equal(first.length, 1);
    assert.equal(first[0]!.status, "completed");
    assert.equal(b1.app.store.getMission(id)?.status, "sleeping");

    // 模拟崩溃现场：running 周期 + 对应检查点 + mission=running。
    const crashStartedAt = now();
    b1.app.store.insertMissionCycle({
      id: "crash-cycle",
      mission_id: id,
      cycle_no: 2,
      trigger_kind: "timer",
      trigger_event_id: null,
      status: "running",
      summary: null,
      checkpoint_json: JSON.stringify({ phase: "planned", cycle_id: "crash-cycle" }),
      lease_owner: "dead-process",
      lease_expires_at: new Date(clockMs + 60_000).toISOString(),
      started_at: crashStartedAt,
      ended_at: null,
      created_at: crashStartedAt,
    });
    b1.app.store.insertMissionCheckpoint({
      id: "crash-checkpoint",
      mission_id: id,
      cycle_id: "crash-cycle",
      state_json: JSON.stringify({ phase: "planned", cycle_id: "crash-cycle" }),
      created_at: crashStartedAt,
    });
    b1.app.store.updateMission(id, { status: "running", updated_at: now() });

    await b1.app.close();
    advance(200_000); // 越过 3 个以上 interval
    const b2 = await openApp(b1.dir); // 启动时 missionWorker.recover() 已执行

    assert.equal(b2.app.store.getMissionCycle("crash-cycle")?.status, "interrupted");
    const eventsAfterRecover = await eventsVia(b2, id);
    const types = eventsAfterRecover.map((e) => e.type as string);
    assert.ok(
      countEvents(
        eventsAfterRecover,
        "cycle.failed",
        (d) => d.reason === "process_restart" && d.cycle?.id === "crash-cycle",
      ) >= 1,
      "缺 crash-cycle 的 cycle.failed(process_restart)",
    );
    assert.ok(types.includes("recovery.started"));
    assert.ok(types.includes("recovery.completed"));

    const detail = await api(b2, "GET", `/api/v1/missions/${id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.mission.status, "ready");

    // 到期补偿：只新增 1 条周期（cycle_no 3）。
    await b2.app.missionWorker.tick();
    const cycles = b2.app.store.listMissionCycles(id) as unknown as Json[];
    assert.equal(cycles.length, 3);
    assert.equal(cycles[0]!.cycle_no, 1);
    assert.equal(cycles[0]!.status, "completed");
    assert.equal(cycles[1]!.id, "crash-cycle");
    assert.equal(cycles[1]!.status, "interrupted");
    assert.equal(cycles[2]!.cycle_no, 3);
    assert.equal(cycles[2]!.status, "completed");

    const events = await eventsVia(b2, id);
    const missed = events.filter(
      (e) => e.type === "wake.skipped" && e.data.reason === "missed_while_paused_or_offline",
    );
    assert.ok(missed.length >= 1, "缺 wake.skipped(missed_while_paused_or_offline)");
    assert.ok((missed[missed.length - 1]!.data.skipped_count as number) >= 2);

    const finalDetail = await api(b2, "GET", `/api/v1/missions/${id}`);
    assert.equal(finalDetail.json.mission.status, "sleeping");
  });

  it("T15 停止后不再新增调用或唤醒，记录保留", async () => {
    const b = await openApp();
    const id = await createStarted(b);
    await b.app.missionWorker.tick();
    assert.equal(b.app.store.listMissionCycles(id).length, 1);
    assert.equal(b.app.store.getMission(id)?.status, "sleeping");

    const wake = await api(b, "POST", `/api/v1/missions/${id}/wake`, {});
    assert.equal(wake.status, 202);
    assert.equal(wake.json.trigger.status, "pending");

    const stopped = await api(b, "POST", `/api/v1/missions/${id}/stop`, {});
    assert.equal(stopped.status, 200);
    assert.equal(stopped.json.mission.status, "archived");
    assert.ok(stopped.json.mission.archived_at !== null);

    const schedules = b.app.store.listSchedules(id) as unknown as Json[];
    assert.ok(
      schedules.every((s) => s.status !== "active" && s.status !== "paused"),
      "stop 后不应残留 active/paused schedule",
    );
    assert.equal(b.app.store.listTriggerEvents(id, { status: "pending" }).length, 0);

    const eventsAfterStop = await eventsVia(b, id);
    const types = eventsAfterStop.map((e) => e.type as string);
    assert.ok(types.includes("mission.stopped"));
    assert.ok(types.includes("mission.archived"));
    assert.ok(
      countEvents(eventsAfterStop, "wake.skipped", (d) => d.reason === "mission_stopped") >= 1,
      "缺 wake.skipped(mission_stopped)",
    );

    // 推进时钟 + 连续 tick：不新增 trigger / cycle。
    const triggersBefore = b.app.store.listTriggerEvents(id).length;
    advance(3_600_000);
    await b.app.missionWorker.tick();
    await b.app.missionWorker.tick();
    assert.equal(b.app.store.listMissionCycles(id).length, 1);
    const triggersAfter = b.app.store.listTriggerEvents(id) as unknown as Json[];
    assert.equal(triggersAfter.length, triggersBefore);
    assert.equal(triggersAfter.length, 2); // start + api wake
    assert.ok(triggersAfter.every((t) => t.status !== "pending"));

    const wakeAfter = await api(b, "POST", `/api/v1/missions/${id}/wake`, {});
    assert.equal(wakeAfter.status, 409);
    assert.equal(codeOf(wakeAfter.json), "NXC-MISSION-INVALID_STATE");
    const startAfter = await api(b, "POST", `/api/v1/missions/${id}/start`, {});
    assert.equal(startAfter.status, 409);
    const pauseAfter = await api(b, "POST", `/api/v1/missions/${id}/pause`, {});
    assert.equal(pauseAfter.status, 409);

    const detail = await api(b, "GET", `/api/v1/missions/${id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.mission.status, "archived");
    assert.equal(detail.json.latest_cycle.cycle_no, 1);

    const events = await eventsVia(b, id);
    assert.ok(events.length > 0, "归档后事件仍应可查");
  });
});
