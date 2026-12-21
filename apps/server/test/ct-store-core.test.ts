import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { SessionView } from "@nexuscore/contracts";
import { createApp } from "../src/app.js";
import type {
  AgentBindingRow,
  AgentRow,
  DecisionResponseRow,
  DecisionRow,
  MissionCycleRow,
  MissionRevisionRow,
  MissionRow,
  PolicyRevisionRow,
  ScheduleRow,
  SessionRow,
  TriggerEventRow,
} from "../src/db.js";
import { Store } from "../src/db.js";

const root = mkdtempSync(join(tmpdir(), "nexuscore-ct-store-"));
after(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 上临时目录偶发被占用，不影响断言。
  }
});

const store = new Store(join(root, "main"));

const CT_TABLES = [
  "missions",
  "mission_revisions",
  "agents",
  "agent_bindings",
  "mission_cycles",
  "schedules",
  "trigger_events",
  "policy_revisions",
  "decisions",
  "decision_responses",
  "resource_pools",
  "budget_periods",
  "mission_usage_ledger",
  "memory_entries",
  "memory_sources",
  "review_runs",
  "review_findings",
  "mission_events",
  "mission_checkpoints",
  "notification_outbox",
  "artifacts",
  "feedback_items",
];

function missionRow(id: string, over: Partial<MissionRow> = {}): MissionRow {
  return {
    id,
    owner_id: "owner-1",
    title: `使命-${id}`,
    status: "active",
    current_version: 1,
    contract_json: JSON.stringify({ goal: "示例" }),
    lead_agent_id: null,
    team_id: null,
    next_wake_at: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    archived_at: null,
    ...over,
  };
}

function sessionRow(id: string, over: Partial<SessionRow> = {}): SessionRow {
  return {
    id,
    title: `会话-${id}`,
    harness: "mock",
    harness_locked: 0,
    harness_session_id: null,
    harness_slot: null,
    harness_profile: null,
    model: null,
    effort: null,
    permission_mode: null,
    workspace_path: null,
    status: "idle",
    adapter_protocol_version: 1,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

describe("CT0 store：迁移 v5", () => {
  it("22 张新表与 sessions.mission_id 齐全，重开幂等", () => {
    const versions = (
      store.db.prepare("SELECT version FROM schema_migrations ORDER BY version ASC").all() as {
        version: number;
      }[]
    ).map((row) => Number(row.version));
    assert.deepEqual(versions, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);

    const tables = new Set(
      (
        store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((row) => row.name),
    );
    for (const table of CT_TABLES) assert.ok(tables.has(table), `缺少表 ${table}`);
    assert.equal(CT_TABLES.length, 22);

    const sessionColumns = (
      store.db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]
    ).map((row) => row.name);
    assert.ok(sessionColumns.includes("mission_id"));

    // 重开同一 dataDir 幂等：迁移条数不变、数据仍在。
    const idemDir = join(root, "idem");
    const first = new Store(idemDir);
    first.insertMission(missionRow("m-idem"));
    first.close();
    const reopened = new Store(idemDir);
    const count = (
      reopened.db.prepare("SELECT COUNT(*) AS c FROM schema_migrations").get() as { c: number }
    ).c;
    assert.equal(count, 22); // … + v19 线一项目/队列/交接 + v20 8.6团队身份审计 + v21 9.1额度中心 + v22 9.2分工规则
    assert.equal(reopened.getMission("m-idem")?.title, "使命-m-idem");
    reopened.close();
  });
});

describe("CT0 store：missions", () => {
  it("insert / get / list / update 与白名单", () => {
    store.insertMission(
      missionRow("m-1", {
        title: "第一使命",
        contract_json: JSON.stringify({ goal: "A" }),
        next_wake_at: "2026-01-02T00:00:00.000Z",
      }),
    );
    store.insertMission(missionRow("m-2", { status: "paused", updated_at: "2026-01-03T00:00:00.000Z" }));

    const fetched = store.getMission("m-1");
    assert.ok(fetched);
    assert.equal(fetched.title, "第一使命");
    assert.equal(fetched.contract_json, JSON.stringify({ goal: "A" }));
    assert.equal(fetched.next_wake_at, "2026-01-02T00:00:00.000Z");
    assert.equal(fetched.archived_at, null);

    assert.deepEqual(
      store.listMissions().map((row) => row.id),
      ["m-2", "m-1"],
    );
    assert.deepEqual(
      store.listMissions({ status: "paused" }).map((row) => row.id),
      ["m-2"],
    );

    store.updateMission("m-1", {
      status: "archived",
      current_version: 2,
      archived_at: "2026-02-01T00:00:00.000Z",
      updated_at: "2026-02-01T00:00:00.000Z",
    });
    const updated = store.getMission("m-1");
    assert.equal(updated?.status, "archived");
    assert.equal(updated?.current_version, 2);
    assert.equal(updated?.archived_at, "2026-02-01T00:00:00.000Z");

    assert.throws(() => store.updateMission("m-1", { owner_id: "x" }), /非法的列/);
  });
});

describe("CT0 store：mission_revisions", () => {
  it("按版本升序、按版本查询，重复 (mission_id, version) 抛错", () => {
    const revision = (id: string, version: number): MissionRevisionRow => ({
      id,
      mission_id: "m-1",
      version,
      contract_json: JSON.stringify({ version }),
      change_summary: null,
      approved_by: null,
      effective_at: null,
      created_at: `2026-01-0${version}T00:00:00.000Z`,
    });
    store.insertMissionRevision(revision("rev-2", 2));
    store.insertMissionRevision(revision("rev-1", 1));

    assert.deepEqual(
      store.listMissionRevisions("m-1").map((row) => row.version),
      [1, 2],
    );
    assert.equal(store.getMissionRevisionByVersion("m-1", 2)?.id, "rev-2");
    assert.equal(store.getMissionRevisionByVersion("m-1", 9), undefined);
    assert.equal(store.getMissionRevision("rev-1")?.version, 1);

    assert.throws(() => store.insertMissionRevision(revision("rev-dup", 1)));
  });
});

describe("CT0 store：agents + agent_bindings", () => {
  it("列表过滤、白名单更新与绑定往返", () => {
    const agent = (id: string, missionId: string | null): AgentRow => ({
      id,
      mission_id: missionId,
      role: "worker",
      name: `智能体-${id}`,
      status: "idle",
      behavior_tendency: null,
      memory_scope: "mission",
      current_binding_id: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    store.insertAgent(agent("a-1", "m-1"));
    store.insertAgent(agent("a-2", "m-2"));

    assert.deepEqual(
      store.listAgents("m-1").map((row) => row.id),
      ["a-1"],
    );
    assert.equal(store.listAgents().length, 2);

    store.updateAgent("a-1", { name: "改名", status: "busy", current_binding_id: "b-1" });
    assert.equal(store.getAgent("a-1")?.name, "改名");
    assert.equal(store.getAgent("a-1")?.current_binding_id, "b-1");
    assert.throws(() => store.updateAgent("a-1", { role: "lead" }), /非法的列/);

    const binding: AgentBindingRow = {
      id: "b-1",
      agent_id: "a-1",
      mission_id: "m-1",
      harness_id: "mock",
      model: "mock-1",
      effort: null,
      permission_mode: null,
      harness_slot: null,
      harness_profile: null,
      session_id: "sess-mission-1",
      status: "active",
      created_at: "2026-01-01T00:00:00.000Z",
      retired_at: null,
    };
    store.insertAgentBinding(binding);
    assert.equal(store.getAgentBinding("b-1")?.agent_id, "a-1");
    assert.equal(store.listAgentBindings("a-1")[0]?.session_id, "sess-mission-1");

    store.updateAgentBinding("b-1", { status: "retired", retired_at: "2026-03-01T00:00:00.000Z" });
    assert.equal(store.getAgentBinding("b-1")?.status, "retired");
    assert.throws(() => store.updateAgentBinding("b-1", { agent_id: "a-2" }), /非法的列/);
  });
});

describe("CT0 store：mission_cycles + schedules + trigger_events", () => {
  it("cycle 唯一约束、schedule 更新与 trigger 去重", () => {
    const cycle = (id: string, cycleNo: number): MissionCycleRow => ({
      id,
      mission_id: "m-1",
      cycle_no: cycleNo,
      trigger_kind: "manual",
      trigger_event_id: null,
      status: "running",
      summary: null,
      checkpoint_json: null,
      lease_owner: null,
      lease_expires_at: null,
      started_at: null,
      ended_at: null,
      created_at: "2026-01-01T00:00:00.000Z",
    });
    store.insertMissionCycle(cycle("c-2", 2));
    store.insertMissionCycle(cycle("c-1", 1));
    assert.deepEqual(
      store.listMissionCycles("m-1").map((row) => row.cycle_no),
      [1, 2],
    );
    assert.throws(() => store.insertMissionCycle(cycle("c-dup", 1)));

    store.updateMissionCycle("c-1", {
      status: "done",
      summary: "完成",
      checkpoint_json: JSON.stringify({ step: 1 }),
      ended_at: "2026-01-02T00:00:00.000Z",
    });
    assert.equal(store.getMissionCycle("c-1")?.status, "done");
    assert.equal(store.getMissionCycle("c-1")?.checkpoint_json, JSON.stringify({ step: 1 }));
    assert.throws(() => store.updateMissionCycle("c-1", { cycle_no: 9 }), /非法的列/);

    const schedule = (id: string, status: string): ScheduleRow => ({
      id,
      mission_id: "m-1",
      kind: "cron",
      status,
      next_wake_at: null,
      timezone: "Asia/Shanghai",
      interval_seconds: 3600,
      reason: null,
      created_by_agent_id: null,
      dedupe_key: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    store.insertSchedule(schedule("sch-1", "active"));
    store.insertSchedule(schedule("sch-2", "paused"));
    assert.equal(store.listSchedules("m-1").length, 2);
    assert.deepEqual(
      store.listSchedules("m-1", { status: "paused" }).map((row) => row.id),
      ["sch-2"],
    );
    store.updateSchedule("sch-1", {
      status: "paused",
      next_wake_at: "2026-01-05T00:00:00.000Z",
    });
    assert.equal(store.getSchedule("sch-1")?.status, "paused");
    assert.equal(store.getSchedule("sch-1")?.next_wake_at, "2026-01-05T00:00:00.000Z");
    assert.throws(() => store.updateSchedule("sch-1", { kind: "once" }), /非法的列/);

    const trigger = (id: string, dedupeKey: string): TriggerEventRow => ({
      id,
      mission_id: "m-1",
      kind: "webhook",
      source: "external",
      dedupe_key: dedupeKey,
      payload_json: "{}",
      status: "pending",
      cycle_id: null,
      received_at: "2026-01-01T00:00:00.000Z",
      processed_at: null,
    });
    store.insertTriggerEvent(trigger("te-1", "k-1"));
    assert.throws(() => store.insertTriggerEvent(trigger("te-dup", "k-1")));
    assert.equal(store.findTriggerEventByDedupe("m-1", "k-1")?.id, "te-1");
    assert.equal(store.findTriggerEventByDedupe("m-1", "k-9"), undefined);
    assert.equal(store.listTriggerEvents("m-1", { status: "pending" }).length, 1);

    store.updateTriggerEvent("te-1", {
      status: "processed",
      cycle_id: "c-1",
      processed_at: "2026-01-02T00:00:00.000Z",
    });
    assert.equal(store.getTriggerEvent("te-1")?.status, "processed");
    assert.equal(store.getTriggerEvent("te-1")?.cycle_id, "c-1");
    assert.throws(() => store.updateTriggerEvent("te-1", { dedupe_key: "k-2" }), /非法的列/);
  });
});

describe("CT0 store：policy_revisions + decisions + decision_responses", () => {
  it("版本唯一、决策过滤/更新与响应升序", () => {
    const policy = (id: string, version: number): PolicyRevisionRow => ({
      id,
      mission_id: "m-1",
      version,
      config_json: JSON.stringify({ version }),
      created_by: "owner-1",
      effective_at: null,
      created_at: `2026-01-0${version}T00:00:00.000Z`,
    });
    store.insertPolicyRevision(policy("pol-1", 1));
    store.insertPolicyRevision(policy("pol-2", 2));
    assert.throws(() => store.insertPolicyRevision(policy("pol-dup", 1)));
    assert.deepEqual(
      store.listPolicyRevisions("m-1").map((row) => row.version),
      [1, 2],
    );
    assert.equal(store.getPolicyRevisionByVersion("m-1", 2)?.id, "pol-2");
    assert.equal(store.getPolicyRevision("pol-1")?.version, 1);

    const decision = (id: string, status: string, createdAt: string): DecisionRow => ({
      id,
      mission_id: "m-1",
      cycle_id: null,
      kind: "approval",
      version: 1,
      title: `决策-${id}`,
      status,
      background: "背景",
      why_now: "现在",
      options_json: "[]",
      recommended_option_id: null,
      risks_json: "[]",
      reversibility: "reversible",
      cost_impact_tokens: null,
      requested_by_agent_id: null,
      expires_at: null,
      created_at: createdAt,
      updated_at: createdAt,
      resolved_at: null,
    });
    store.insertDecision(decision("d-1", "pending", "2026-01-01T00:00:00.000Z"));
    store.insertDecision(decision("d-2", "resolved", "2026-01-02T00:00:00.000Z"));

    assert.deepEqual(
      store.listDecisions("m-1").map((row) => row.id),
      ["d-2", "d-1"],
    );
    assert.deepEqual(
      store.listDecisions("m-1", { status: "pending" }).map((row) => row.id),
      ["d-1"],
    );

    store.updateDecision("d-1", { status: "resolved", resolved_at: "2026-01-03T00:00:00.000Z" });
    assert.equal(store.getDecision("d-1")?.status, "resolved");
    assert.equal(store.getDecision("d-1")?.resolved_at, "2026-01-03T00:00:00.000Z");
    assert.throws(() => store.updateDecision("d-1", { mission_id: "m-2" }), /非法的列/);

    const response = (id: string, createdAt: string): DecisionResponseRow => ({
      id,
      decision_id: "d-1",
      response: "approve",
      option_id: null,
      conditions: null,
      responded_by: "owner-1",
      created_at: createdAt,
    });
    store.insertDecisionResponse(response("dr-2", "2026-01-02T00:00:00.000Z"));
    store.insertDecisionResponse(response("dr-1", "2026-01-01T00:00:00.000Z"));
    assert.deepEqual(
      store.listDecisionResponses("d-1").map((row) => row.id),
      ["dr-1", "dr-2"],
    );
    assert.equal(store.getDecisionResponse("dr-1")?.response, "approve");
  });
});

describe("CT0 store：会话可见性（store 层）", () => {
  it("listSessions 只含普通会话，listAllSessions / listMissionSessions 覆盖使命会话", () => {
    store.insertSession(sessionRow("s-plain", { mission_id: null }));
    store.insertSession(sessionRow("s-mission", { mission_id: "m-1", kind: "mission_member" }));
    // 接缝5：lead 本人是 user_chat 带使命引用，必须留在普通列表里。
    store.insertSession(sessionRow("s-lead", { mission_id: "m-1", kind: "user_chat" }));

    assert.deepEqual(
      store.listSessions().map((row) => row.id).sort(),
      ["s-lead", "s-plain"],
    );
    assert.deepEqual(
      store.listAllSessions().map((row) => row.id).sort(),
      ["s-lead", "s-mission", "s-plain"],
    );
    assert.deepEqual(
      store.listMissionSessions("m-1").map((row) => row.id).sort(),
      ["s-lead", "s-mission"],
    );
    assert.equal(store.getSession("s-mission")?.mission_id, "m-1");

    // 给普通会话加使命引用不许把它藏起来（可见性只认 kind）。
    store.updateSession("s-plain", { mission_id: "m-1" });
    assert.deepEqual(store.listSessions().map((row) => row.id).sort(), ["s-lead", "s-plain"]);
    assert.deepEqual(store.listMissionSessions("m-1").map((row) => row.id).sort(), ["s-lead", "s-mission", "s-plain"]);
  });
});

describe("CT0：会话可见性（runtime / HTTP 层）", () => {
  it("runtime 与 GET /api/v1/sessions 默认不含使命内部会话，include_mission=1 时包含", async () => {
    const dir = mkdtempSync(join(root, "app-"));
    const app = await createApp(
      {
        ...process.env,
        NEXUSCORE_DATA_DIR: dir,
        NEXUSCORE_PORT: "0",
        NEXUSCORE_AUTH_TOKEN: "test-token",
      },
      undefined,
      { teams: { startWorker: false } },
    );
    try {
      const plain = await app.runtime.createSession({ harness: "mock", title: "普通会话" });
      const mission = await app.runtime.createSession(
        { harness: "mock", title: "使命内部会话" },
        { missionId: "m-1" },
      );
      assert.equal(plain.mission_id, null);
      assert.equal(mission.mission_id, "m-1");
      assert.equal(app.runtime.getSession(mission.id).mission_id, "m-1");

      assert.deepEqual(
        app.runtime.listSessions().map((view) => view.id),
        [plain.id],
      );
      assert.deepEqual(
        app.runtime
          .listAllSessions()
          .map((view) => view.id)
          .sort(),
        [mission.id, plain.id].sort(),
      );

      const address = app.server.app.server.address();
      if (address === null || typeof address === "string") throw new Error("没绑上端口");
      const base = `http://127.0.0.1:${address.port}`;
      const get = async (path: string, token: string | null) => {
        const headers: Record<string, string> = {};
        if (token !== null) headers["authorization"] = `Bearer ${token}`;
        const response = await fetch(`${base}${path}`, { headers });
        return { status: response.status, json: (await response.json()) as unknown };
      };

      const unauthorized = await get("/api/v1/sessions", null);
      assert.equal(unauthorized.status, 401);

      const normal = (await get("/api/v1/sessions", "test-token")).json as {
        sessions: SessionView[];
      };
      assert.deepEqual(
        normal.sessions.map((view) => view.id),
        [plain.id],
      );

      const included = (await get("/api/v1/sessions?include_mission=1", "test-token")).json as {
        sessions: SessionView[];
      };
      assert.deepEqual(
        included.sessions.map((view) => view.id).sort(),
        [mission.id, plain.id].sort(),
      );
      assert.equal(
        included.sessions.find((view) => view.id === mission.id)?.mission_id,
        "m-1",
      );
    } finally {
      await app.close();
    }
  });
});
