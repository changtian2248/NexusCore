// CT6-BE-03：使命洞察（周期/任务/预算/记忆/审查/决策摘要）集成测试。
// 真实 HTTP + 临时 dataDir + 可控时钟；后台 worker 关闭，周期用 stub 执行器手动 tick。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES, missionInsightsResponseSchema } from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";

const TOKEN = "test-token";
const roots: string[] = [];
const booted: AppHandle[] = [];

after(async () => {
  // 兜底：断言失败也不能遗留 HTTP 监听句柄，否则 node --test 不退出。
  for (const app of booted) {
    try {
      await app.close();
    } catch {
      // 已由用例内显式关闭过，忽略二次关闭错误。
    }
  }
  booted.length = 0;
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
  now: () => string;
  advance: (ms: number) => void;
}

async function boot(): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct6-insights-"));
  roots.push(dir);
  let clockMs = Date.parse("2026-03-04T00:00:00.000Z");
  const now = (): string => new Date(clockMs).toISOString();
  const advance = (ms: number): void => {
    clockMs += ms;
  };
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false, service: { now }, worker: { now, leaseMs: 60_000 } },
      ct2: { decisions: { now }, budget: { now } },
      nxm: { memory: { now }, freshEyes: { now } },
      nxmAutomation: { startWorker: false, now },
      ct4: { cycleExecutor: "stub" },
      ct6: { insights: { now } },
    },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");

  const originalClose = app.close.bind(app);
  let closed = false;
  app.close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await originalClose();
  };
  booted.push(app);
  return { app, base: `http://127.0.0.1:${address.port}`, dir, now, advance };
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

function errorCode(json: Json): string {
  return json.error.code as string;
}

function missionBody(title: string): Record<string, unknown> {
  return {
    title,
    purpose: "验证 CT6 使命洞察",
    objective: "汇总周期/任务/预算/记忆/审查/决策计数",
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
    decision_authority: "strict_supervision",
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
  };
}

async function createMission(
  b: Booted,
  title: string,
): Promise<{ missionId: string; leadId: string }> {
  const res = await api(b, "POST", "/api/v1/missions", { body: missionBody(title) });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return {
    missionId: res.json.mission.id as string,
    leadId: res.json.mission.lead_agent_id as string,
  };
}

async function getInsights(b: Booted, missionId: string): Promise<Json> {
  const res = await api(b, "GET", `/api/v1/missions/${missionId}/insights`);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return missionInsightsResponseSchema.parse(res.json).insights;
}

describe("CT6-BE-03 使命洞察", () => {
  it("1. 新建使命（未启动）：各计数为 0、last_cycle_summary null、budget 字段为数字或 null", async () => {
    const b = await boot();
    try {
      const { missionId } = await createMission(b, "洞察使命一");
      const insights = await getInsights(b, missionId);

      assert.equal(insights.mission_id, missionId);
      assert.equal(insights.generated_at, b.now());
      assert.deepEqual(insights.cycles, {
        total: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
        interrupted: 0,
        running: 0,
      });
      assert.deepEqual(insights.tasks, {
        total: 0,
        succeeded: 0,
        failed: 0,
        running: 0,
        ready: 0,
        blocked: 0,
      });
      assert.equal(insights.memory_entries_count, 0);
      assert.equal(insights.review_runs_count, 0);
      assert.equal(insights.review_findings_count, 0);
      assert.equal(insights.pending_decisions_count, 0);
      assert.equal(insights.last_cycle_summary, null);

      // lean 策略默认无硬上限：数值字段为 number，上限字段为 null。
      assert.equal(insights.budget.used_tokens, 0);
      assert.equal(insights.budget.reserved_tokens, 0);
      assert.equal(insights.budget.unknown_usage_tokens, 0);
      assert.equal(typeof insights.budget.used_tokens, "number");
      assert.equal(typeof insights.budget.reserved_tokens, "number");
      assert.equal(typeof insights.budget.unknown_usage_tokens, "number");
      assert.equal(insights.budget.hard_limit_tokens, null);
      assert.equal(insights.budget.available_tokens, null);
    } finally {
      await b.app.close();
    }
  });

  it("2. 运行一个周期（stub 执行器）：cycles 计数、last_cycle_summary 非空、budget 字段存在", async () => {
    const b = await boot();
    try {
      const { missionId } = await createMission(b, "洞察使命二");
      const started = await api(b, "POST", `/api/v1/missions/${missionId}/start`, { body: {} });
      assert.equal(started.status, 200, JSON.stringify(started.json));
      assert.equal(started.json.mission.status, "ready");

      await b.app.missionWorker.tick();

      const insights = await getInsights(b, missionId);
      assert.ok(insights.cycles.total >= 1);
      assert.ok(insights.cycles.completed >= 1);
      assert.equal(insights.cycles.failed, 0);
      assert.equal(insights.cycles.running, 0);
      assert.equal(insights.cycles.total, b.app.store.listMissionCycles(missionId).length);
      assert.ok(
        insights.last_cycle_summary !== null && insights.last_cycle_summary.length > 0,
        "成功周期应带摘要",
      );
      assert.equal(typeof insights.budget.used_tokens, "number");
      assert.equal(typeof insights.budget.reserved_tokens, "number");
      assert.equal(typeof insights.budget.unknown_usage_tokens, "number");
      assert.equal(insights.budget.used_tokens, 0);
      assert.equal(insights.budget.reserved_tokens, 0);
    } finally {
      await b.app.close();
    }
  });

  it("3. 计入任务/记忆/审查/决策/预算：2 任务（1 succeeded/1 ready）、1 记忆、1 审查 run + 1 finding、1 pending 决策、budget 硬上限与未知用量", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "洞察使命三");

      // ── 团队 + 2 个任务（任务一 succeeded，任务二 ready） ──
      const sessionRes = await api(b, "POST", "/api/v1/sessions", {
        body: { harness: "mock", title: "洞察团队父会话" },
      });
      assert.equal(sessionRes.status, 201, JSON.stringify(sessionRes.json));
      const parentSessionId = sessionRes.json.session.id as string;
      const teamRes = await api(b, "POST", "/api/v1/teams", {
        body: {
          name: "洞察团队",
          parent_session_id: parentSessionId,
          lead: { name: "队长", harness_id: "mock" },
        },
      });
      assert.equal(teamRes.status, 201, JSON.stringify(teamRes.json));
      const teamId = teamRes.json.team.id as string;
      b.app.store.updateMission(missionId, { team_id: teamId, updated_at: b.now() });

      const task1 = await api(b, "POST", `/api/v1/teams/${teamId}/tasks`, {
        body: { title: "任务一", description: "已成功任务" },
      });
      assert.equal(task1.status, 201, JSON.stringify(task1.json));
      assert.equal(task1.json.task.status, "ready");
      const task2 = await api(b, "POST", `/api/v1/teams/${teamId}/tasks`, {
        body: { title: "任务二", description: "待执行任务" },
      });
      assert.equal(task2.status, 201, JSON.stringify(task2.json));
      assert.equal(task2.json.task.status, "ready");
      b.app.store.updateTeamTask(task1.json.task.id as string, {
        status: "succeeded",
        ended_at: b.now(),
      });

      // ── 1 条使命 scope 记忆 ──
      const missionRow = b.app.store.getMission(missionId);
      assert.ok(missionRow !== undefined);
      b.app.memoryProvisioner.ensureMissionScopes(missionRow, { leadAgentId: leadId });
      const scopeId = `scope_mission_${missionId}`;
      const entryRes = await api(b, "POST", `/api/v1/memory/scopes/${scopeId}/entries`, {
        body: {
          scope_id: scopeId,
          type: "project",
          title: "洞察记忆条目",
          summary: "使命内经验",
          body_md: "用于验证洞察统计的使命记忆条目。",
          tags: ["洞察"],
        },
      });
      assert.equal(entryRes.status, 201, JSON.stringify(entryRes.json));

      // ── 1 个 pending 决策 ──
      const decisionRes = await api(b, "POST", `/api/v1/missions/${missionId}/decisions`, {
        body: { kind: "approval", title: "洞察待决策" },
      });
      assert.equal(decisionRes.status, 201, JSON.stringify(decisionRes.json));
      assert.equal(decisionRes.json.decision.status, "pending");

      // ── 1 个审查 run + 1 条 finding ──
      const runRes = await api(b, "POST", `/api/v1/missions/${missionId}/fresh-eyes/run`, {
        body: { harness_id: "mock", prepare_only: true },
      });
      assert.equal(runRes.status, 201, JSON.stringify(runRes.json));
      const reviewRunId = runRes.json.review_run.id as string;
      const reportRes = await api(
        b,
        "POST",
        `/api/v1/missions/${missionId}/fresh-eyes/${reviewRunId}/report`,
        {
          body: {
            summary: "洞察审查结论",
            findings: [
              {
                title: "发现一",
                category: "correctness",
                severity: "medium",
                observation: "观察一",
              },
            ],
          },
        },
      );
      assert.equal(reportRes.status, 200, JSON.stringify(reportRes.json));

      // ── 预算：硬上限 5000；未知用量预留 300、结算 260 ──
      const patchBudget = await api(b, "PATCH", `/api/v1/missions/${missionId}/budget`, {
        body: { hard_limit_tokens: 5000 },
      });
      assert.equal(patchBudget.status, 200, JSON.stringify(patchBudget.json));
      const reserved = b.app.missionBudget.reserve(missionId, { tokens: 300, source: "unknown" });
      assert.equal(reserved.ok, true);
      if (reserved.ok) {
        b.app.missionBudget.settle(missionId, reserved.entry.id, {
          tokens: 260,
          source: "unknown",
        });
      }

      const insights = await getInsights(b, missionId);
      assert.deepEqual(insights.cycles, {
        total: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
        interrupted: 0,
        running: 0,
      });
      assert.deepEqual(insights.tasks, {
        total: 2,
        succeeded: 1,
        failed: 0,
        running: 0,
        ready: 1,
        blocked: 0,
      });
      assert.equal(insights.memory_entries_count, 1);
      assert.equal(insights.review_runs_count, 1);
      assert.equal(insights.review_findings_count, 1);
      assert.equal(insights.pending_decisions_count, 1);
      assert.equal(insights.last_cycle_summary, null);
      assert.deepEqual(insights.budget, {
        used_tokens: 260,
        reserved_tokens: 0,
        unknown_usage_tokens: 260,
        hard_limit_tokens: 5000,
        available_tokens: 4740,
      });
    } finally {
      await b.app.close();
    }
  });

  it("4. 不存在使命 404 NXC-MISSION-NOT_FOUND；无 token 401", async () => {
    const b = await boot();
    try {
      const missing = await api(b, "GET", "/api/v1/missions/mission-nope/insights");
      assert.equal(missing.status, 404, JSON.stringify(missing.json));
      assert.equal(errorCode(missing.json), ERROR_CODES.MISSION_NOT_FOUND);
      assert.equal(errorCode(missing.json), "NXC-MISSION-NOT_FOUND");

      const noToken = await api(b, "GET", "/api/v1/missions/mission-nope/insights", {
        token: null,
      });
      assert.equal(noToken.status, 401);
      assert.equal(errorCode(noToken.json), ERROR_CODES.AUTH_UNAUTHORIZED);

      const { missionId } = await createMission(b, "洞察使命四");
      const noTokenExisting = await api(b, "GET", `/api/v1/missions/${missionId}/insights`, {
        token: null,
      });
      assert.equal(noTokenExisting.status, 401);
      assert.equal(errorCode(noTokenExisting.json), ERROR_CODES.AUTH_UNAUTHORIZED);
    } finally {
      await b.app.close();
    }
  });
});
