// CT1-BE-02b：MissionWorker（持久调度 / 租约 / 占位周期 / 启动恢复）集成测试。
// 真实 HTTP + 临时 dataDir + 注入时钟；mission worker 定时器关闭，手动 tick()。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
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
  dir: string;
  clock: () => string;
  advance: (ms: number) => void;
  setClock: (iso: string) => void;
}

/** 临时 dataDir + 可控时钟；同一 dir 可重复 createApp（模拟重启）。 */
async function bootMission(opts: { dir?: string; clockIso?: string } = {}): Promise<Booted> {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "nexuscore-mission-worker-"));
  if (opts.dir === undefined) roots.push(dir);
  let clockMs = Date.parse(opts.clockIso ?? "2026-12-19T00:00:00.000Z");
  const now = (): string => new Date(clockMs).toISOString();
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false, service: { now }, worker: { now, leaseMs: 60_000 } },
      ct4: { cycleExecutor: "stub" },
    },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return {
    app,
    base: `http://127.0.0.1:${address.port}`,
    dir,
    clock: now,
    advance: (ms: number) => {
      clockMs += ms;
    },
    setClock: (iso: string) => {
      clockMs = Date.parse(iso);
    },
  };
}

async function api(
  b: Booted,
  method: string,
  path: string,
  options: { body?: unknown } = {},
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const response = await fetch(`${b.base}${path}`, init);
  return { status: response.status, json: (await response.json()) as Json };
}

/** 合法契约：默认 interval 60s 唤醒。 */
function missionBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "使命 W",
    purpose: "验证 CT1 worker 调度",
    objective: "跑通调度/租约/恢复",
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

async function createStarted(b: Booted, overrides: Record<string, unknown> = {}): Promise<string> {
  const created = await api(b, "POST", "/api/v1/missions", { body: missionBody(overrides) });
  assert.equal(created.status, 201);
  const id = created.json.mission.id as string;
  const started = await api(b, "POST", `/api/v1/missions/${id}/start`, { body: {} });
  assert.equal(started.status, 200);
  return id;
}

function eventsOf(b: Booted, id: string): Json[] {
  return b.app.store.listMissionEvents(id, 0, 500) as unknown as Json[];
}

function eventTypes(b: Booted, id: string): string[] {
  return eventsOf(b, id).map((row) => row.type as string);
}

function findEvent(b: Booted, id: string, type: string): Json | undefined {
  return eventsOf(b, id).find((row) => row.type === type);
}

function dataOf(row: Json | undefined): Json {
  return row === undefined ? {} : (JSON.parse(row.data_json) as Json);
}

function activeWake(b: Booted, id: string): Json[] {
  return (b.app.store.listSchedules(id) as unknown as Json[]).filter(
    (row) => row.kind === "wake" && row.status === "active",
  );
}

describe("CT1 MissionWorker（调度 / 租约 / 占位周期 / 恢复）", () => {
  it("1. start + tick：跑首个周期 → sleeping / 检查点 / wake schedule / 不建会话", async () => {
    const b = await bootMission();
    try {
      const id = await createStarted(b);
      await b.app.missionWorker.tick();

      const detail = await api(b, "GET", `/api/v1/missions/${id}`);
      assert.equal(detail.status, 200);
      assert.equal(detail.json.mission.status, "sleeping");
      assert.equal(detail.json.active_cycle, null);
      assert.equal(detail.json.latest_cycle.status, "completed");
      assert.equal(detail.json.latest_cycle.cycle_no, 1);
      assert.equal(detail.json.mission.next_wake_at, new Date(Date.parse(b.clock()) + 60_000).toISOString());

      assert.ok(b.app.store.listMissionCheckpoints(id).length >= 1);
      assert.equal(b.app.store.listMissionCycles(id).length, 1);

      const types = eventTypes(b, id);
      for (const type of [
        "mission.started",
        "cycle.started",
        "cycle.checkpointed",
        "cycle.completed",
        "wake.scheduled",
      ]) {
        assert.ok(types.includes(type), `缺事件 ${type}`);
      }

      const wakes = activeWake(b, id);
      assert.equal(wakes.length, 1);
      assert.equal(wakes[0].interval_seconds, 60);

      const triggers = b.app.store.listTriggerEvents(id) as unknown as Json[];
      const startTrigger = triggers.find((row) => row.source === "mission.start");
      assert.ok(startTrigger !== undefined);
      assert.equal(startTrigger.status, "processed");
      assert.equal(startTrigger.cycle_id, detail.json.latest_cycle.id);

      assert.equal(b.app.store.listSessions().length, 0);
    } finally {
      await b.app.close();
    }
  });

  it("2. 到点触发：schedule 到期 → wake.triggered(source=schedule) → 新周期", async () => {
    const b = await bootMission();
    try {
      const id = await createStarted(b);
      await b.app.missionWorker.tick();
      b.advance(60_000);
      await b.app.missionWorker.tick();

      const cycles = b.app.store.listMissionCycles(id) as unknown as Json[];
      assert.equal(cycles.length, 2);
      assert.equal(cycles[1]!.cycle_no, 2);
      assert.equal(cycles[1]!.status, "completed");

      const triggers = b.app.store.listTriggerEvents(id) as unknown as Json[];
      const fromSchedule = triggers.filter((row) => row.source === "schedule");
      assert.equal(fromSchedule.length, 1);
      assert.equal(fromSchedule[0]!.status, "processed");

      assert.equal(
        activeWake(b, id)[0]!.next_wake_at,
        new Date(Date.parse(b.clock()) + 60_000).toISOString(),
      );
      const triggered = eventsOf(b, id).filter((row) => row.type === "wake.triggered");
      assert.ok(
        triggered.some((row) => dataOf(row).source === "schedule"),
        "缺 source=schedule 的 wake.triggered",
      );
    } finally {
      await b.app.close();
    }
  });

  it("3. 重复 tick 幂等（T02 核心）：同一时钟多次 tick 只产生一个周期", async () => {
    const b = await bootMission();
    try {
      const id = await createStarted(b);
      await b.app.missionWorker.tick();
      b.advance(60_000);
      await b.app.missionWorker.tick();
      const before = b.app.store.listTriggerEvents(id).length;
      assert.equal(b.app.store.listMissionCycles(id).length, 2);

      await b.app.missionWorker.tick();
      await b.app.missionWorker.tick();
      assert.equal(b.app.store.listMissionCycles(id).length, 2);
      assert.equal(b.app.store.listTriggerEvents(id).length, before);

      b.advance(60_000);
      await b.app.missionWorker.tick();
      await b.app.missionWorker.tick();
      assert.equal(b.app.store.listMissionCycles(id).length, 3);
    } finally {
      await b.app.close();
    }
  });

  it("4. pending 合并：两次 wake 只跑一个周期，其余 coalesced", async () => {
    const b = await bootMission();
    try {
      const id = await createStarted(b);
      await b.app.missionWorker.tick();
      assert.equal(b.app.store.listMissionCycles(id).length, 1);

      const w1 = await api(b, "POST", `/api/v1/missions/${id}/wake`, {
        body: { client_request_id: "req-1" },
      });
      assert.equal(w1.status, 202);
      const w2 = await api(b, "POST", `/api/v1/missions/${id}/wake`, {
        body: { client_request_id: "req-2" },
      });
      assert.equal(w2.status, 202);
      assert.equal(b.app.store.listTriggerEvents(id, { status: "pending" }).length, 2);

      await b.app.missionWorker.tick();
      assert.equal(b.app.store.listMissionCycles(id).length, 2);
      assert.equal(b.app.store.listTriggerEvents(id, { status: "pending" }).length, 0);

      const coalesced = eventsOf(b, id).filter(
        (row) => row.type === "wake.skipped" && dataOf(row).reason === "coalesced",
      );
      assert.equal(coalesced.length, 1);
    } finally {
      await b.app.close();
    }
  });

  it("5. running 有效租约：pending trigger 被 skipped(cycle_in_progress)，不新增周期", async () => {
    const b = await bootMission();
    try {
      const id = await createStarted(b);
      await b.app.missionWorker.tick();
      const cyclesBefore = b.app.store.listMissionCycles(id).length;

      b.app.store.insertMissionCycle({
        id: "cycle-running-1",
        mission_id: id,
        cycle_no: 2,
        trigger_kind: "manual",
        trigger_event_id: null,
        status: "running",
        summary: null,
        checkpoint_json: null,
        lease_owner: "other",
        lease_expires_at: new Date(Date.parse(b.clock()) + 60_000).toISOString(),
        started_at: b.clock(),
        ended_at: null,
        created_at: b.clock(),
      });
      b.app.store.updateMission(id, { status: "running" });
      b.app.store.insertTriggerEvent({
        id: "trigger-pending-1",
        mission_id: id,
        kind: "manual",
        source: "api.wake",
        dedupe_key: "api:pending-1",
        payload_json: JSON.stringify({ reason: null }),
        status: "pending",
        cycle_id: null,
        received_at: b.clock(),
        processed_at: null,
      });

      await b.app.missionWorker.tick();
      assert.equal(b.app.store.listMissionCycles(id).length, cyclesBefore + 1);
      const trigger = b.app.store.getTriggerEvent("trigger-pending-1");
      assert.equal(trigger?.status, "skipped");
      const running = b.app.store.getMissionCycle("cycle-running-1");
      assert.equal(running?.status, "running");
      const skipped = eventsOf(b, id).filter(
        (row) => row.type === "wake.skipped" && dataOf(row).reason === "cycle_in_progress",
      );
      assert.equal(skipped.length, 1);
    } finally {
      await b.app.close();
    }
  });

  it("6. pause/resume 补偿：暂停期间不触发，恢复后恰好补一个周期并推进 next_wake_at", async () => {
    const b = await bootMission();
    try {
      const id = await createStarted(b);
      await b.app.missionWorker.tick();
      assert.equal(b.app.store.listMissionCycles(id).length, 1);

      const paused = await api(b, "POST", `/api/v1/missions/${id}/pause`, { body: {} });
      assert.equal(paused.status, 200);
      b.advance(180_000);
      await b.app.missionWorker.tick();
      assert.equal(b.app.store.listMissionCycles(id).length, 1);
      assert.equal(b.app.store.listTriggerEvents(id, { status: "pending" }).length, 0);

      const resumed = await api(b, "POST", `/api/v1/missions/${id}/resume`, { body: {} });
      assert.equal(resumed.status, 200);
      await b.app.missionWorker.tick();

      const cycles = b.app.store.listMissionCycles(id) as unknown as Json[];
      assert.equal(cycles.length, 2);
      assert.equal(cycles[1]!.cycle_no, 2);
      assert.equal(cycles[1]!.status, "completed");

      const wake = activeWake(b, id)[0]!;
      assert.ok(Date.parse(wake.next_wake_at as string) > Date.parse(b.clock()));

      const missed = eventsOf(b, id).filter(
        (row) => row.type === "wake.skipped" && dataOf(row).reason === "missed_while_paused_or_offline",
      );
      assert.equal(missed.length, 1);
      assert.ok((dataOf(missed[0]).skipped_count as number) >= 2);

      const detail = await api(b, "GET", `/api/v1/missions/${id}`);
      assert.equal(detail.json.mission.status, "sleeping");
    } finally {
      await b.app.close();
    }
  });

  it("7. 错过多周期只补一次：skipped_count===2 且新 next_wake_at 严格大于当前时钟", async () => {
    const b = await bootMission();
    try {
      const id = await createStarted(b);
      await b.app.missionWorker.tick();
      b.advance(185_000);
      await b.app.missionWorker.tick();

      assert.equal(b.app.store.listMissionCycles(id).length, 2);
      const missed = findEvent(b, id, "wake.skipped");
      const data = dataOf(missed);
      assert.equal(data.reason, "missed_while_paused_or_offline");
      assert.equal(data.skipped_count, 2);
      const wake = activeWake(b, id)[0]!;
      assert.ok(Date.parse(wake.next_wake_at as string) > Date.parse(b.clock()));
    } finally {
      await b.app.close();
    }
  });

  it("8. 租约过期：旧周期 interrupted(lease_expired)，随后跑一个新周期", async () => {
    const b = await bootMission();
    try {
      const id = await createStarted(b);
      b.app.store.insertMissionCycle({
        id: "cycle-stale-1",
        mission_id: id,
        cycle_no: 1,
        trigger_kind: "manual",
        trigger_event_id: null,
        status: "running",
        summary: null,
        checkpoint_json: null,
        lease_owner: "dead-process",
        lease_expires_at: new Date(Date.parse(b.clock()) - 1000).toISOString(),
        started_at: b.clock(),
        ended_at: null,
        created_at: b.clock(),
      });
      b.app.store.updateMission(id, { status: "running" });

      await b.app.missionWorker.tick();

      const stale = b.app.store.getMissionCycle("cycle-stale-1");
      assert.equal(stale?.status, "interrupted");
      const failed = eventsOf(b, id).filter(
        (row) => row.type === "cycle.failed" && dataOf(row).reason === "lease_expired",
      );
      assert.equal(failed.length, 1);

      const cycles = b.app.store.listMissionCycles(id) as unknown as Json[];
      assert.equal(cycles.length, 2);
      assert.equal(cycles[1]!.cycle_no, 2);
      assert.equal(cycles[1]!.status, "completed");

      const detail = await api(b, "GET", `/api/v1/missions/${id}`);
      assert.equal(detail.json.mission.status, "sleeping");
    } finally {
      await b.app.close();
    }
  });

  it("9. recover：重启后 running cycle → interrupted + recovery 事件 + ready；二次 recover 幂等", async () => {
    const b = await bootMission();
    const dir = b.dir;
    try {
      const id = await createStarted(b);
      b.app.store.insertMissionCycle({
        id: "cycle-crash-1",
        mission_id: id,
        cycle_no: 1,
        trigger_kind: "manual",
        trigger_event_id: null,
        status: "running",
        summary: null,
        checkpoint_json: null,
        lease_owner: "crashed",
        lease_expires_at: new Date(Date.parse(b.clock()) + 600_000).toISOString(),
        started_at: b.clock(),
        ended_at: null,
        created_at: b.clock(),
      });
      b.app.store.updateMission(id, { status: "running" });

      // archived 使命 + running cycle：recover 只清周期，不动使命。
      const created = await api(b, "POST", "/api/v1/missions", { body: missionBody({ title: "归档使命" }) });
      const archivedId = created.json.mission.id as string;
      b.app.store.updateMission(archivedId, { status: "archived", archived_at: b.clock() });
      b.app.store.insertMissionCycle({
        id: "cycle-archived-1",
        mission_id: archivedId,
        cycle_no: 1,
        trigger_kind: "manual",
        trigger_event_id: null,
        status: "running",
        summary: null,
        checkpoint_json: null,
        lease_owner: "crashed",
        lease_expires_at: new Date(Date.parse(b.clock()) + 600_000).toISOString(),
        started_at: b.clock(),
        ended_at: null,
        created_at: b.clock(),
      });

      await b.app.close();
      const b2 = await bootMission({ dir });
      try {
        const crashed = b2.app.store.getMissionCycle("cycle-crash-1");
        assert.equal(crashed?.status, "interrupted");
        assert.equal(b2.app.store.getMission(id)?.status, "ready");

        const types = eventTypes(b2, id);
        assert.ok(types.includes("recovery.started"));
        assert.ok(types.includes("recovery.completed"));
        const failed = eventsOf(b2, id).filter(
          (row) => row.type === "cycle.failed" && dataOf(row).reason === "process_restart",
        );
        assert.equal(failed.length, 1);

        assert.equal(b2.app.store.getMissionCycle("cycle-archived-1")?.status, "interrupted");
        assert.equal(b2.app.store.getMission(archivedId)?.status, "archived");

        const countBefore = eventsOf(b2, id).length;
        b2.app.missionWorker.recover();
        assert.equal(eventsOf(b2, id).length, countBefore);
      } finally {
        await b2.app.close();
      }
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // 清理失败不影响断言结果。
      }
    }
  });

  it("10. manual_only：周期完成但无下次唤醒、无 active wake schedule、无 wake.scheduled", async () => {
    const b = await bootMission();
    try {
      const id = await createStarted(b, {
        wake_policy: {
          mode: "manual_only",
          min_cooldown_seconds: 0,
          max_next_wake_days: 30,
          timezone: "UTC",
          interval_seconds: null,
        },
      });
      await b.app.missionWorker.tick();

      const detail = await api(b, "GET", `/api/v1/missions/${id}`);
      assert.equal(detail.json.mission.status, "sleeping");
      assert.equal(detail.json.mission.next_wake_at, null);
      assert.equal(detail.json.latest_cycle.status, "completed");
      assert.equal(activeWake(b, id).length, 0);
      assert.ok(!eventTypes(b, id).includes("wake.scheduled"));

      b.advance(3_600_000);
      await b.app.missionWorker.tick();
      assert.equal(b.app.store.listMissionCycles(id).length, 1);
    } finally {
      await b.app.close();
    }
  });

  it("11. archived 使命的到期 schedule：置 cancelled，不建 trigger / 周期，不抛错", async () => {
    const b = await bootMission();
    try {
      const created = await api(b, "POST", "/api/v1/missions", {
        body: missionBody({ title: "已归档" }),
      });
      const id = created.json.mission.id as string;
      b.app.store.updateMission(id, { status: "archived", archived_at: b.clock() });
      b.app.store.insertSchedule({
        id: "schedule-archived-1",
        mission_id: id,
        kind: "wake",
        status: "active",
        next_wake_at: new Date(Date.parse(b.clock()) - 60_000).toISOString(),
        timezone: "UTC",
        interval_seconds: 60,
        reason: "cycle_completed",
        created_by_agent_id: null,
        dedupe_key: null,
        created_at: b.clock(),
        updated_at: b.clock(),
      });

      await b.app.missionWorker.tick();

      assert.equal(b.app.store.getSchedule("schedule-archived-1")?.status, "cancelled");
      assert.equal(b.app.store.listTriggerEvents(id).length, 0);
      assert.equal(b.app.store.listMissionCycles(id).length, 0);
    } finally {
      await b.app.close();
    }
  });
});
