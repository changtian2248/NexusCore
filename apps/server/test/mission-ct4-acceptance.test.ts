// CT4-BE-07：CT4 验收测试集（docs/CT4_SPEC.md §4/§5/§7、docs/CT_DESIGN.md §19.1 T11/T12/T13/T16/T17/T18）。
// 真实 HTTP + 临时 dataDir + 脚本化 HarnessAdapter（不触发真实 harness）＋可控时钟；worker 手动 tick()。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  ERROR_CODES,
  NxcError,
  agentBindingChangeResponseSchema,
  freshEyesRunResponseSchema,
  memoryInjectionSchema,
  missionBudgetViewSchema,
  type AdapterEvent,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
  type HarnessDescriptor,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import type { ScheduleRow, Store } from "../src/db.js";
import { HttpError } from "../src/errors.js";

const TOKEN = "test-token";
const roots: string[] = [];
const booted: AppHandle[] = [];

after(async () => {
  // 兜底：任何断言失败都不能遗留 HTTP 监听句柄，否则 node --test 不退出。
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

interface ScriptedAdapterOptions {
  id: string;
  model: string;
  onRun: (input: AdapterRunInput) => string | Promise<string>;
  usageTotal?: number | null | ((input: AdapterRunInput) => number | null);
}

interface ScriptedAdapterHandle extends HarnessAdapter {
  calls: AdapterRunInput[];
}

function usageEvent(total: number): AdapterEvent {
  return {
    type: "usage",
    data: {
      usage: {
        input_tokens: total,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: 0,
        total_tokens: total,
        source: "provider",
        final: true,
      },
    },
  };
}

/** 测试内脚本化适配器：按 onRun 返回文本，不调用任何真实模型；默认不 yield usage。 */
function makeScriptedAdapter(options: ScriptedAdapterOptions): ScriptedAdapterHandle {
  const calls: AdapterRunInput[] = [];
  return {
    id: options.id,
    protocol_version: ADAPTER_PROTOCOL_VERSION,
    calls,
    async describe(): Promise<HarnessDescriptor> {
      return {
        id: options.id,
        name: `脚本化执行器 ${options.id}`,
        description: "测试注入：脚本化响应，不调用任何真实模型",
        installed: true,
        version: "1.0.0",
        auth_state: "configured",
        availability: "ready",
        unavailable_reason: null,
        capabilities: {
          streaming: true,
          resume: true,
          cancel: true,
          models: true,
          slots: false,
          profiles: false,
          permission_modes: ["default", "plan"],
          efforts: ["low", "medium", "high"],
        },
        models: [{ id: options.model, label: `${options.id} 默认模型`, is_default: true }],
      };
    },
    run(input: AdapterRunInput): AdapterRun {
      calls.push(input);
      const events = (async function* (): AsyncGenerator<AdapterEvent> {
        yield {
          type: "harness.session",
          data: { harness_session_id: `${options.id}-${input.session_id}-${input.turn_id}` },
        };
        const text = await options.onRun(input);
        yield {
          type: "item.text.delta",
          data: { item_id: `${input.turn_id}:text:0`, delta: text },
        };
        const usage =
          typeof options.usageTotal === "function"
            ? options.usageTotal(input)
            : options.usageTotal;
        if (typeof usage === "number" && Number.isFinite(usage)) {
          yield usageEvent(usage);
        }
      })();
      return {
        events,
        cancel: async () => {
          // 脚本化事件流自行结束，无需实际取消。
        },
      };
    },
  };
}

/** 临时 dataDir + 可控时钟；默认不启动 team/mission/automation 定时 worker。 */
async function boot(adapters: HarnessAdapter[]): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct4-acceptance-"));
  roots.push(dir);
  let clockMs = Date.parse("2026-12-19T00:00:00.000Z");
  const now = (): string => new Date(clockMs).toISOString();
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    adapters,
    {
      teams: { startWorker: false },
      missions: { startWorker: false, service: { now }, worker: { now, leaseMs: 60_000 } },
      ct2: { decisions: { now }, budget: { now } },
      nxm: { memory: { now }, freshEyes: { now } },
      nxmAutomation: { startWorker: false, now },
      ct4: {
        lead: { harness: "alpha", model: "alpha-1", permission_mode: "plan" },
        pollIntervalMs: 5,
      },
    },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  // 幂等关闭保护 + 登记，保证断言失败时也不会遗留监听句柄。
  const originalClose = app.close.bind(app);
  let closed = false;
  app.close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await originalClose();
  };
  booted.push(app);
  return {
    app,
    base: `http://127.0.0.1:${address.port}`,
    dir,
    now,
    advance: (ms: number) => {
      clockMs += ms;
    },
  };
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

const INTERVAL_WAKE = {
  mode: "interval",
  min_cooldown_seconds: 0,
  interval_seconds: 60,
  max_next_wake_days: 30,
  timezone: "UTC",
};

function missionContract(
  title: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    title,
    purpose: "验证 CT4 验收场景",
    objective: "跑通 T11/T12/T13/T16/T17/T18 验收",
    metrics: [{ name: "完成数", baseline: "0", target: "1", unit: null }],
    deadline: null,
    review_interval: null,
    wake_policy: INTERVAL_WAKE,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "collaborative_delegation",
    behavior_tendency: "faithful_executor",
    resource_strategy: "frontier",
    ...overrides,
  };
}

async function createMission(
  b: Booted,
  title: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const res = await api(b, "POST", "/api/v1/missions", missionContract(title, overrides));
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.mission.id as string;
}

async function startMission(b: Booted, missionId: string): Promise<void> {
  const res = await api(b, "POST", `/api/v1/missions/${missionId}/start`, {});
  assert.equal(res.status, 200, JSON.stringify(res.json));
}

/** 合法 leadCyclePlanSchema 对象；可用 overrides 合并字段。 */
function makePlan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    summary: "周期规划完成",
    assessment: { status: "on_track", progress_note: "正常推进", metric_updates: [] },
    tasks: [],
    decisions: [],
    budget_increase_request: null,
    memory_updates: [],
    next_wake_seconds: null,
    complete: false,
    ...overrides,
  };
}

/** 带 ```json 围栏的合法计划文本。 */
function planText(overrides: Record<string, unknown> = {}): string {
  return `\`\`\`json\n${JSON.stringify(makePlan(overrides))}\n\`\`\``;
}

function eventsOf(
  b: Booted,
  missionId: string,
): Array<{ type: string; data: Json; cycle_id: string | null }> {
  return b.app.store.listMissionEvents(missionId, 0, 1000).map((row) => ({
    type: row.type,
    data: JSON.parse(row.data_json) as Json,
    cycle_id: row.cycle_id,
  }));
}

function teamEventsOf(b: Booted, teamId: string): Array<{ type: string; data: Json }> {
  return b.app.store.listTeamEvents(teamId, 0, 1000).map((row) => ({
    type: row.type,
    data: JSON.parse(row.data_json) as Json,
  }));
}

function activeWakeSchedules(b: Booted, missionId: string): ScheduleRow[] {
  return b.app.store
    .listSchedules(missionId)
    .filter((schedule) => schedule.kind === "wake" && schedule.status === "active");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitTurnDone(store: Store, sessionId: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const turn = store.latestTurn(sessionId);
    if (turn === undefined || turn.status !== "running") return;
    if (Date.now() > deadline) throw new Error("等待轮次结束超时");
    await sleep(10);
  }
}

/** 驱动团队任务板直到全部任务 succeeded（tick → 等待成员轮次 → 再 tick 收尾/解锁）。 */
async function driveTeamTasks(app: AppHandle, teamId: string, maxRounds = 20): Promise<void> {
  for (let round = 0; round < maxRounds; round += 1) {
    await app.worker.tick();
    for (const member of app.store.listTeamMembers(teamId)) {
      const turn = app.store.latestTurn(member.session_id);
      if (turn !== undefined && turn.status === "running") {
        await waitTurnDone(app.store, member.session_id);
      }
    }
    const tasks = app.store.listTeamTasks(teamId);
    const activeAttempts = app.store.listTeamAttemptsByStatus(teamId, [
      "queued",
      "starting",
      "running",
    ]);
    const runningMembers = app.store
      .listTeamMembers(teamId)
      .filter((member) => member.status === "running");
    if (
      tasks.length > 0 &&
      tasks.every((task) => task.status === "succeeded") &&
      activeAttempts.length === 0 &&
      runningMembers.length === 0
    ) {
      return;
    }
  }
  const tasks = app.store.listTeamTasks(teamId);
  throw new Error(
    `团队任务未在限定轮次内完成: ${tasks.map((task) => `${task.title}:${task.status}`).join(", ")}`,
  );
}

describe("CT4 验收测试集（T11/T12/T13/T16/T17/T18）", () => {
  it("T11 跨 Harness 持久成员协作 + 临时审查会话独立", async () => {
    const alpha = makeScriptedAdapter({
      id: "alpha",
      model: "alpha-1",
      onRun: (input) => {
        if (input.text.includes("NEXUSCORE_LEAD_PLAN_V1")) {
          return planText({
            summary: "T11 首周期规划",
            tasks: [
              {
                key: "t1",
                title: "Alpha 任务",
                description: "由主 Agent 执行的持久任务",
                priority: "high",
                depends_on: [],
                evidence_sources: ["契约目标"],
              },
            ],
            memory_updates: [
              {
                type: "project",
                title: "团队约定",
                summary: "跨 Harness 协作",
                body_md: "Alpha 与 Beta 持久成员协作",
                tags: ["t11"],
              },
            ],
          });
        }
        return "Alpha 成员已完成任务";
      },
    });
    const beta = makeScriptedAdapter({
      id: "beta",
      model: "beta-1",
      onRun: () => "Beta 成员已完成任务",
    });
    const b = await boot([alpha, beta]);
    const id = await createMission(b, "使命 T11 跨 Harness 团队");
    await startMission(b, id);

    await b.app.missionWorker.tick();

    const missionRow = b.app.store.getMission(id)!;
    assert.equal(missionRow.status, "sleeping");
    assert.ok(missionRow.team_id !== null);
    const teamId = missionRow.team_id;
    const initialTasks = b.app.store.listTeamTasks(teamId);
    assert.equal(initialTasks.length, 1);
    assert.ok(["ready", "running"].includes(initialTasks[0]!.status));
    const t1 = initialTasks[0]!;
    assert.equal(t1.title, "Alpha 任务");
    const detailAfterPlan = b.app.teams.getTeamDetail(teamId);
    const leadMember = detailAfterPlan.members.find((member) => member.role === "lead")!;
    assert.ok(leadMember !== undefined);
    assert.equal(t1.assignee_member_id, leadMember.id);
    assert.equal(leadMember.harness_id, "alpha");
    assert.equal(alpha.calls.length, 1);
    assert.ok(alpha.calls[0]!.text.includes("NEXUSCORE_LEAD_PLAN_V1"));

    // 新增 beta 持久成员 + 依赖 t1 的第二个任务。
    const betaMember = await b.app.teams.addMember(teamId, {
      name: "Beta 成员",
      harness_id: "beta",
      model: "beta-1",
    });
    assert.equal(betaMember.harness_id, "beta");
    const t2 = b.app.teams.createTask(teamId, {
      title: "Beta 任务",
      description: "由 Beta 持久成员执行的跨 Harness 任务",
      assignee_member_id: betaMember.id,
      depends_on: [t1.id],
    });
    assert.equal(b.app.store.listTeamTasks(teamId).length, 2);

    const idsBefore = b.app.store
      .listTeamMembers(teamId)
      .map((member) => ({ id: member.id, session_id: member.session_id }));
    await driveTeamTasks(b.app, teamId);
    // 多 tick 后成员 id 与 session_id 保持不变（持久成员）。
    await b.app.worker.tick();
    const idsAfter = b.app.store
      .listTeamMembers(teamId)
      .map((member) => ({ id: member.id, session_id: member.session_id }));
    assert.deepEqual(idsAfter, idsBefore);
    assert.equal(idsAfter.length, 2);

    const finalTasks = b.app.store.listTeamTasks(teamId);
    assert.equal(finalTasks.length, 2);
    assert.ok(finalTasks.every((task) => task.status === "succeeded"));
    assert.equal(b.app.store.getTeamTask(t1.id)!.status, "succeeded");
    assert.equal(b.app.store.getTeamTask(t2.id)!.status, "succeeded");

    // alpha 处理规划 + 自己的任务；beta 只处理自己的任务，captured inputs 对应标题/描述。
    assert.equal(alpha.calls.length, 2);
    assert.equal(beta.calls.length, 1);
    assert.ok(
      alpha.calls.some(
        (call) =>
          call.session_id === leadMember.session_id &&
          call.text.includes("Alpha 任务") &&
          call.text.includes("由主 Agent 执行的持久任务"),
      ),
    );
    assert.ok(
      beta.calls.some(
        (call) =>
          call.session_id === betaMember.session_id &&
          call.text.includes("Beta 任务") &&
          call.text.includes("由 Beta 持久成员执行的跨 Harness 任务"),
      ),
    );

    const teamEvents = teamEventsOf(b, teamId);
    assert.ok(teamEvents.some((event) => event.type === "task.status" && event.data.to === "succeeded"));
    assert.ok(
      teamEvents.some((event) => event.type === "attempt.status" && event.data.status === "succeeded"),
    );
    assert.equal(
      teamEvents.filter((event) => event.type === "attempt.status" && event.data.status === "succeeded")
        .length,
      2,
    );

    // 临时审查会话独立：beta harness 发起 Fresh-Eyes，审查员零记忆且不是团队成员。
    const missionScopeId = `scope_mission_${id}`;
    const reviewRes = await api(b, "POST", `/api/v1/missions/${id}/fresh-eyes/run`, {
      harness_id: "beta",
    prepare_only: true, allow_downgrade: true,
    });
    assert.equal(reviewRes.status, 201, JSON.stringify(reviewRes.json));
    const review = freshEyesRunResponseSchema.parse(reviewRes.json);
    const reviewerAgent = b.app.store.getAgent(review.reviewer_agent_id);
    assert.equal(reviewerAgent?.role, "temp_reviewer");
    assert.equal(reviewerAgent?.memory_scope, "none");
    const reviewerSession = b.app.store.getSession(review.reviewer_session_id);
    assert.equal(reviewerSession?.mission_id, id);
    assert.equal(reviewerSession?.harness_session_id, null);
    assert.ok((reviewerSession?.title ?? "").includes("Fresh-Eyes"));
    assert.equal(
      b.app.store
        .listTeamMembers(teamId)
        .some((member) => member.session_id === review.reviewer_session_id),
      false,
    );
    const isReviewerDenied = (error: unknown): boolean =>
      error instanceof HttpError &&
      error.code === ERROR_CODES.MEMORY_ACCESS_DENIED &&
      error.status === 403;
    assert.throws(
      () => b.app.memory.index({ kind: "reviewer", id: review.reviewer_agent_id }, missionScopeId),
      isReviewerDenied,
    );
    // 审查准备不会调用 beta 适配器。
    assert.equal(beta.calls.length, 1);
  });

  it("T12 更换 Harness/模型保留 Agent 身份、使命与授权记忆", async () => {
    const alpha = makeScriptedAdapter({
      id: "alpha",
      model: "alpha-1",
      onRun: (input) => {
        if (!input.text.includes("NEXUSCORE_LEAD_PLAN_V1")) return "not plan";
        return planText({
          summary: "首周期写入使命钥匙",
          memory_updates: [
            {
              type: "project",
              title: "使命钥匙",
              summary: "代号 K-42",
              body_md: "长期保留的事实 K-42",
              tags: ["key"],
            },
          ],
        });
      },
    });
    const beta = makeScriptedAdapter({
      id: "beta",
      model: "beta-2",
      onRun: (input) => {
        if (!input.text.includes("NEXUSCORE_LEAD_PLAN_V1")) return "not plan";
        return planText({ summary: "换绑后的第二周期" });
      },
    });
    const b = await boot([alpha, beta]);
    const title = "使命 T12 身份换绑";
    const id = await createMission(b, title);
    await startMission(b, id);
    await b.app.missionWorker.tick();

    const missionScopeId = `scope_mission_${id}`;
    const entriesAfterFirst = b.app.memory.store.listMemoryEntries(missionScopeId, {
      status: "active",
    });
    assert.equal(entriesAfterFirst.length, 1);
    assert.equal(entriesAfterFirst[0]!.title, "使命钥匙");
    assert.ok(entriesAfterFirst[0]!.body_md.includes("K-42"));

    const missionRow = b.app.store.getMission(id)!;
    const leadAgentId = missionRow.lead_agent_id!;
    const bindingsBefore = b.app.store.listAgentBindings(leadAgentId);
    assert.equal(bindingsBefore.length, 1);
    const oldBinding = bindingsBefore[0]!;
    const oldSessionId = oldBinding.session_id!;
    assert.ok(oldSessionId.length > 0);
    assert.equal(b.app.store.getSession(oldSessionId)?.mission_id, id);
    assert.equal(alpha.calls.length, 1);
    assert.equal(alpha.calls[0]!.session_id, oldSessionId);
    assert.equal(beta.calls.length, 0);

    const patchRes = await api(b, "PATCH", `/api/v1/agents/${leadAgentId}/binding`, {
      harness_id: "beta",
      model: "beta-2",
      permission_mode: "plan",
      reason: "切换执行器",
    });
    assert.equal(patchRes.status, 200, JSON.stringify(patchRes.json));
    const changed = agentBindingChangeResponseSchema.parse(patchRes.json);
    const newSessionId = changed.session.id;
    assert.equal(changed.agent.id, leadAgentId);
    assert.notEqual(changed.agent.current_binding_id, oldBinding.id);
    assert.equal(changed.agent.current_binding_id, changed.binding.id);
    assert.equal(changed.binding.harness_id, "beta");
    assert.equal(changed.binding.model, "beta-2");
    assert.equal(changed.binding.permission_mode, "plan");
    assert.equal(changed.binding.status, "active");
    const retired = b.app.store.getAgentBinding(oldBinding.id)!;
    assert.equal(retired.status, "retired");
    assert.ok(retired.retired_at !== null);
    assert.equal(changed.session.harness_session_id, null);
    assert.equal(changed.session.mission_id, id);
    assert.notEqual(changed.session.id, oldSessionId);
    assert.ok(b.app.store.getSession(oldSessionId) !== undefined);

    // 新会话已获 mission scope 授权：注入清单包含原使命记忆。
    const injectionRes = await api(b, "GET", `/api/v1/sessions/${newSessionId}/memory-injection`);
    assert.equal(injectionRes.status, 200, JSON.stringify(injectionRes.json));
    const injection = memoryInjectionSchema.parse(injectionRes.json);
    assert.ok(injection.scopes.some((scope) => scope.id === missionScopeId));
    assert.ok(injection.index_text.includes("使命钥匙"));
    const directIndex = b.app.memory.index({ kind: "session", id: newSessionId }, missionScopeId);
    assert.ok(directIndex.content.includes("使命钥匙"));

    // 推进时钟跑下一周期：新绑定 beta 被调用，alpha 不再增加。
    b.advance(60_000);
    await b.app.missionWorker.tick();
    assert.equal(alpha.calls.length, 1);
    assert.equal(beta.calls.length, 1);
    const betaCall = beta.calls[0]!;
    assert.equal(betaCall.session_id, newSessionId);
    assert.equal(betaCall.model, "beta-2");
    assert.equal(betaCall.permission_mode, "plan");
    assert.ok(betaCall.text.includes(title));
    assert.ok(betaCall.text.includes("验证 CT4 验收场景"));
    assert.ok(betaCall.text.includes("使命钥匙"));

    const entriesAfterSecond = b.app.memory.store.listMemoryEntries(missionScopeId, {
      status: "active",
    });
    assert.equal(entriesAfterSecond.length, 1);
    assert.equal(entriesAfterSecond[0]!.title, "使命钥匙");
    const agents = b.app.store.listAgents(id);
    assert.equal(agents.length, 1);
    assert.equal(agents[0]!.id, leadAgentId);
    const missionSessions = b.app.store.listMissionSessions(id);
    // B5：lead 就是主控本人，不再另开成员会话；旧主控+新主控。
    assert.equal(missionSessions.length, 2);
    assert.ok([oldSessionId, newSessionId].every((sid) => missionSessions.some((s) => s.id === sid)));
    assert.ok(missionSessions.every((session) => session.mission_id === id));
    const cycles = b.app.store.listMissionCycles(id);
    assert.equal(cycles.length, 2);
    assert.ok(cycles.every((cycle) => cycle.status === "completed"));
    const plainList = await api(b, "GET", "/api/v1/sessions");
    assert.equal(plainList.status, 200);
    const plainIds = (plainList.json.sessions as Json[]).map((session) => session.id as string);
    assert.equal(plainIds.includes(oldSessionId), false);
    assert.equal(plainIds.includes(newSessionId), false);
  });

  it("T13 提前达标/进度落后按契约产生不同后续策略", async () => {
    const plans: string[] = [];
    const alpha = makeScriptedAdapter({
      id: "alpha",
      model: "alpha-1",
      onRun: (input) => {
        if (!input.text.includes("NEXUSCORE_LEAD_PLAN_V1")) return "not plan";
        const next = plans.shift();
        if (next === undefined) throw new Error("T13 计划队列为空");
        return next;
      },
    });
    const beta = makeScriptedAdapter({ id: "beta", model: "beta-1", onRun: () => "unused" });
    const b = await boot([alpha, beta]);

    // ① on_target=complete + complete:true → 完成使命。
    const id1 = await createMission(b, "T13 达标完成", {
      completion_policy: { on_target: "complete", on_behind: "replan", on_deadline: "report" },
    });
    await startMission(b, id1);
    plans.push(planText({ summary: "目标提前达成", complete: true, assessment: { status: "achieved", progress_note: "达成", metric_updates: [{ name: "完成数", current: "1" }] } }));
    await b.app.missionWorker.tick();
    const m1 = b.app.store.getMission(id1)!;
    assert.equal(m1.status, "completed");
    assert.equal(m1.next_wake_at, null);
    assert.equal(activeWakeSchedules(b, id1).length, 0);
    const ev1 = eventsOf(b, id1);
    assert.ok(ev1.some((event) => event.type === "mission.completed"));
    assert.ok(b.app.store.listMissionCycles(id1)[0]!.summary!.startsWith("[mission_completed] "));

    // ② on_target=maintain + achieved → sleeping + 保留唤醒。
    const id2 = await createMission(b, "T13 达标维护", {
      completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    });
    await startMission(b, id2);
    plans.push(
      planText({
        summary: "达标后进入维护",
        assessment: { status: "achieved", progress_note: "已达成", metric_updates: [{ name: "完成数", current: "1" }] },
      }),
    );
    await b.app.missionWorker.tick();
    const m2 = b.app.store.getMission(id2)!;
    assert.equal(m2.status, "sleeping");
    assert.ok(m2.next_wake_at !== null);
    const wakes2 = activeWakeSchedules(b, id2);
    assert.equal(wakes2.length, 1);
    assert.ok(wakes2[0]!.next_wake_at !== null);
    assert.equal(wakes2[0]!.next_wake_at, m2.next_wake_at);
    assert.equal(eventsOf(b, id2).some((event) => event.type === "mission.completed"), false);
    assert.ok(b.app.store.listMissionCycles(id2)[0]!.summary!.startsWith("[maintain] "));

    // ③ on_behind=request_budget + at_risk + 增额申请 → pending budget_increase 决策。
    const id3 = await createMission(b, "T13 落后增额", {
      completion_policy: { on_target: "maintain", on_behind: "request_budget", on_deadline: "report" },
    });
    await startMission(b, id3);
    plans.push(
      planText({
        summary: "进度落后申请追加",
        assessment: { status: "at_risk", progress_note: "落后", metric_updates: [] },
        budget_increase_request: { amount_tokens: 5000, reason: "需要追加" },
      }),
    );
    await b.app.missionWorker.tick();
    const m3 = b.app.store.getMission(id3)!;
    assert.equal(m3.status, "sleeping");
    assert.ok(m3.next_wake_at !== null);
    assert.equal(activeWakeSchedules(b, id3).length, 1);
    const pending3 = b.app.store.listDecisions(id3, { status: "pending" });
    assert.equal(pending3.length, 1);
    assert.equal(pending3[0]!.kind, "budget_increase");
    assert.equal(pending3[0]!.cost_impact_tokens, 5000);
    assert.ok(eventsOf(b, id3).some((event) => event.type === "budget.increase_requested"));
    assert.ok(b.app.store.listMissionCycles(id3)[0]!.summary!.startsWith("[budget_request] "));

    // ④ on_behind=replan + at_risk 无增额 → 正常休眠，无新决策。
    const id4 = await createMission(b, "T13 落后重规划", {
      completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    });
    await startMission(b, id4);
    plans.push(
      planText({
        summary: "落后后重排计划",
        assessment: { status: "at_risk", progress_note: "落后", metric_updates: [] },
      }),
    );
    await b.app.missionWorker.tick();
    const m4 = b.app.store.getMission(id4)!;
    assert.equal(m4.status, "sleeping");
    assert.ok(m4.next_wake_at !== null);
    assert.equal(activeWakeSchedules(b, id4).length, 1);
    assert.equal(b.app.store.listDecisions(id4, { status: "pending" }).length, 0);
    assert.ok(b.app.store.listMissionCycles(id4)[0]!.summary!.startsWith("[replan] "));

    // ⑤ on_target=expand_or_complete + achieved → 扩展目标 approval 决策并休眠。
    const id5 = await createMission(b, "T13 达标扩展", {
      completion_policy: { on_target: "expand_or_complete", on_behind: "replan", on_deadline: "report" },
    });
    await startMission(b, id5);
    plans.push(
      planText({
        summary: "目标达成等待扩展决定",
        assessment: { status: "achieved", progress_note: "达成", metric_updates: [{ name: "完成数", current: "1" }] },
      }),
    );
    await b.app.missionWorker.tick();
    const m5 = b.app.store.getMission(id5)!;
    assert.equal(m5.status, "waiting_approval");
    const pending5 = b.app.store.listDecisions(id5, { status: "pending" });
    assert.equal(pending5.length, 1);
    assert.equal(pending5[0]!.kind, "approval");
    assert.ok(pending5[0]!.title.includes("扩展目标"));
    assert.equal(plans.length, 0);
    assert.equal(alpha.calls.length, 5);
  });

  it("T16 并发周期不重复预留、重放/已应用检查点幂等", async () => {
    const concurrentPlan = planText({
      summary: "并发唯一计划",
      tasks: [
        {
          key: "t1",
          title: "并发任务",
          description: "并发周期唯一任务",
          priority: "high",
          depends_on: [],
          evidence_sources: ["契约目标"],
        },
      ],
      decisions: [
        {
          kind: "approval",
          title: "并发决策",
          background: "并发周期只需一个决策",
          why_now: "验证幂等",
          options: [{ id: "yes", label: "同意", description: "继续执行", estimated_impact: null }],
          recommended_option_id: "yes",
          risks: [],
          reversibility: "reversible",
          cost_impact_tokens: null,
        },
      ],
      memory_updates: [
        {
          type: "project",
          title: "并发记忆",
          summary: "唯一记忆摘要",
          body_md: "唯一记忆正文",
          tags: ["concurrency"],
        },
      ],
    });
    const alpha = makeScriptedAdapter({
      id: "alpha",
      model: "alpha-1",
      onRun: (input) =>
        input.text.includes("NEXUSCORE_LEAD_PLAN_V1") ? concurrentPlan : "not plan",
    });
    const beta = makeScriptedAdapter({ id: "beta", model: "beta-1", onRun: () => "unused" });
    const b = await boot([alpha, beta]);
    const id = await createMission(b, "使命 T16 并发幂等");
    await startMission(b, id);

    // 并发 tick：ticking 互斥 + 触发合并 → 只产生 1 个周期/1 次 lead 调用/1 条预留。
    await Promise.all([
      b.app.missionWorker.tick(),
      b.app.missionWorker.tick(),
      b.app.missionWorker.tick(),
    ]);

    const missionRow = b.app.store.getMission(id)!;
    assert.ok(missionRow.team_id !== null);
    const teamId = missionRow.team_id;
    const scopeId = `scope_mission_${id}`;
    const leadId = missionRow.lead_agent_id!;
    const cycles = b.app.store.listMissionCycles(id);
    assert.equal(cycles.length, 1);
    assert.equal(cycles[0]!.status, "completed");
    assert.equal(alpha.calls.length, 1);
    const ledger = b.app.store.listMissionUsageLedger(id);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.kind, "reserve");
    assert.equal(ledger[0]!.reserved_amount, 200_000);
    assert.equal(ledger[0]!.status, "settled");
    assert.equal(b.app.store.listTeamTasks(teamId).length, 1);
    assert.equal(b.app.store.listDecisions(id).length, 1);
    assert.equal(b.app.memory.store.listMemoryEntries(scopeId, { status: "active" }).length, 1);
    assert.equal(missionRow.status, "sleeping");

    // 重放已完成周期：直接返回，不新增任何实体或模型调用。
    const trigger = b.app.store
      .listTriggerEvents(id)
      .find((row) => row.status === "processed")!;
    assert.ok(trigger !== undefined);
    await b.app.missionExecutor.run(missionRow, cycles[0]!, trigger);
    assert.equal(alpha.calls.length, 1);
    assert.equal(b.app.store.listMissionCycles(id).length, 1);
    assert.equal(b.app.store.listTeamTasks(teamId).length, 1);
    assert.equal(b.app.store.listDecisions(id).length, 1);
    assert.equal(b.app.memory.store.listMemoryEntries(scopeId, { status: "active" }).length, 1);

    // 另一 running 周期预写 phase=applied 检查点：执行器只做评估收尾，不重复创建实体。
    const begun = b.app.missions.beginCycle(id, trigger, "t16-replay-lease", 60_000);
    b.app.missions.checkpointCycle(begun.cycle.id, { phase: "applied" });
    await b.app.missionExecutor.run(begun.mission, begun.cycle, trigger);
    const replayedCycle = b.app.store.getMissionCycle(begun.cycle.id)!;
    assert.equal(replayedCycle.status, "completed");
    assert.equal(alpha.calls.length, 2);
    assert.equal(b.app.store.getMission(id)!.status, "sleeping");
    assert.equal(b.app.store.listTeamTasks(teamId).length, 1);
    assert.equal(b.app.store.listDecisions(id).length, 1);
    assert.equal(b.app.memory.store.listMemoryEntries(scopeId, { status: "active" }).length, 1);
    const eventsAfterReplay = eventsOf(b, id);
    assert.equal(eventsAfterReplay.filter((event) => event.type === "task.assigned").length, 1);
    assert.equal(eventsAfterReplay.filter((event) => event.type === "decision.requested").length, 1);
    assert.equal(eventsAfterReplay.filter((event) => event.type === "memory.updated").length, 1);

    // memory 幂等键 `cycle:<id>:m0` 重复 upsert 不产生重复条目。
    const entries = b.app.memory.store.listMemoryEntries(scopeId, { status: "active" });
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.idempotency_key, `cycle:${cycles[0]!.id}:m0`);
    const replayedUpsert = b.app.memory.upsertEntry(
      { kind: "agent", id: leadId },
      {
        scope_id: scopeId,
        type: "project",
        title: "并发记忆",
        summary: "唯一记忆摘要",
        body_md: "唯一记忆正文",
        tags: ["concurrency"],
        source_refs: [],
        idempotency_key: `cycle:${cycles[0]!.id}:m0`,
        change_reason: "test replay idempotency",
      },
    );
    assert.equal(replayedUpsert.created, false);
    assert.equal(replayedUpsert.entry.id, entries[0]!.id);
    assert.equal(b.app.memory.store.listMemoryEntries(scopeId, { status: "active" }).length, 1);
  });

  it("T17 上游额度耗尽与未知用量保守预算", async () => {
    let mode: "quota" | "unknown" = "quota";
    const alpha = makeScriptedAdapter({
      id: "alpha",
      model: "alpha-1",
      onRun: (input) => {
        if (!input.text.includes("NEXUSCORE_LEAD_PLAN_V1")) return "not plan";
        if (mode === "quota") throw new NxcError(ERROR_CODES.HARNESS_BLOCKED, "quota exceeded");
        return planText({ summary: "未知用量成功" });
      },
    });
    const beta = makeScriptedAdapter({ id: "beta", model: "beta-1", onRun: () => "unused" });
    const b = await boot([alpha, beta]);

    // (a) 上游配额耗尽：HARNESS_BLOCKED → budget_blocked + 保守结算，不再唤醒。
    const idA = await createMission(b, "T17 上游额度耗尽");
    await startMission(b, idA);
    await b.app.missionWorker.tick();

    const missionA = b.app.store.getMission(idA)!;
    assert.equal(missionA.status, "budget_blocked");
    assert.equal(missionA.next_wake_at, null);
    const eventsA = eventsOf(b, idA);
    const exhausted = eventsA.find((event) => event.type === "budget.exhausted");
    assert.ok(exhausted !== undefined);
    assert.equal(exhausted!.data.reason, "upstream_quota");
    const failedA = eventsA.find((event) => event.type === "cycle.failed");
    assert.ok(failedA !== undefined);
    assert.equal(failedA!.data.reason, "upstream_quota");
    const ledgerA = b.app.store.listMissionUsageLedger(idA);
    assert.equal(ledgerA.length, 1);
    assert.equal(ledgerA[0]!.kind, "reserve");
    assert.equal(ledgerA[0]!.reserved_amount, 200_000);
    assert.equal(ledgerA[0]!.status, "settled");
    assert.equal(ledgerA[0]!.settled_amount, 200_000);
    assert.equal(ledgerA[0]!.source, "unknown");
    assert.equal(b.app.store.listMissionCycles(idA).length, 1);
    assert.equal(alpha.calls.length, 1);

    b.advance(60_000);
    await b.app.missionWorker.tick();
    assert.equal(alpha.calls.length, 1);
    assert.equal(b.app.store.listMissionCycles(idA).length, 1);
    assert.equal(b.app.store.getMission(idA)!.status, "budget_blocked");

    // (b) 成功回合但不 yield usage：仍按预留额保守结算，source 保持 unknown。
    // A9：(a) 的 BLOCKED 已经把 alpha 的断路器断开了，同一执行器在冷却
    // 里会被停派。模拟用户修好账号后手动闭合，再跑 (b)。
    for (const breaker of b.app.runtime.breakers.list()) b.app.runtime.breakers.reset(breaker.key);
    mode = "unknown";
    const idB = await createMission(b, "T17 未知用量保守预算");
    await startMission(b, idB);
    await b.app.missionWorker.tick();

    const missionB = b.app.store.getMission(idB)!;
    assert.equal(missionB.status, "sleeping");
    assert.ok(missionB.next_wake_at !== null);
    const ledgerB = b.app.store.listMissionUsageLedger(idB);
    assert.equal(ledgerB.length, 1);
    assert.equal(ledgerB[0]!.kind, "reserve");
    assert.equal(ledgerB[0]!.reserved_amount, 200_000);
    assert.equal(ledgerB[0]!.status, "settled");
    assert.equal(ledgerB[0]!.settled_amount, 200_000);
    assert.equal(ledgerB[0]!.source, "unknown");
    assert.equal(alpha.calls.length, 2);
    const budgetRes = await api(b, "GET", `/api/v1/missions/${idB}/budget`);
    assert.equal(budgetRes.status, 200, JSON.stringify(budgetRes.json));
    const budgetView = missionBudgetViewSchema.parse(budgetRes.json);
    assert.equal(budgetView.mission_id, idB);
    assert.equal(budgetView.used_tokens, 200_000);
    assert.equal(budgetView.unknown_usage_tokens, 200_000);
    assert.equal(budgetView.reserved_tokens, 0);
    assert.equal(budgetView.available_tokens, null);
    assert.equal(
      alpha.calls.filter((call) => call.text.includes("NEXUSCORE_LEAD_PLAN_V1")).length,
      2,
    );
  });

  it("T18 长期运行无无限唤醒/孤儿会话/记忆失控", async () => {
    let cycleIndex = 0;
    const alpha = makeScriptedAdapter({
      id: "alpha",
      model: "alpha-1",
      onRun: (input) => {
        if (!input.text.includes("NEXUSCORE_LEAD_PLAN_V1")) return "not plan";
        cycleIndex += 1;
        const n = cycleIndex;
        return planText({
          summary: `长期周期 ${n}`,
          tasks: [
            {
              key: `t${n}`,
              title: `长期任务 ${n}`,
              description: `第 ${n} 个周期的线性任务`,
              depends_on: [],
            },
          ],
          memory_updates: [
            {
              type: "feedback",
              title: `长期经验 ${n}`,
              summary: `第 ${n} 周期经验摘要`,
              body_md: `第 ${n} 周期沉淀的长期经验`,
              tags: ["long-run"],
              experience: {
                event: `周期 ${n}`,
                reason: "长期运行",
                outcome: "稳定",
                rule: "每周期只沉淀一条经验",
                validation_status: "observed",
                confidence: 0.7,
              },
            },
          ],
        });
      },
    });
    const beta = makeScriptedAdapter({ id: "beta", model: "beta-1", onRun: () => "unused" });
    const b = await boot([alpha, beta]);
    const id = await createMission(b, "使命 T18 长期运行");
    await startMission(b, id);

    // 首次 tick 在 start 后立即执行，随后每次推进 60s 触发下一周期，共 5 个周期。
    for (let i = 0; i < 5; i += 1) {
      if (i > 0) b.advance(60_000);
      await b.app.missionWorker.tick();
    }

    const missionRow = b.app.store.getMission(id)!;
    assert.ok(missionRow.team_id !== null);
    const teamId = missionRow.team_id;
    const scopeId = `scope_mission_${id}`;
    const leadId = missionRow.lead_agent_id!;
    assert.equal(missionRow.status, "sleeping");
    const cycles = b.app.store.listMissionCycles(id);
    assert.equal(cycles.length, 5);
    assert.ok(cycles.every((cycle) => cycle.status === "completed"));
    assert.equal(alpha.calls.length, 5);
    assert.equal(cycleIndex, 5);

    // 无孤儿会话：lead 就是主控本人，跑五周期也只有一个。
    assert.equal(b.app.store.listMissionSessions(id).length, 1);
    assert.equal(b.app.store.listAgentBindings(leadId).length, 1);
    assert.equal(b.app.store.listTeams().length, 1);
    assert.deepEqual(
      b.app.store.listTeams().map((team) => team.id),
      [teamId],
    );

    // wake schedule 唯一且随最后周期更新；团队任务线性 5 条。
    const activeWakes = activeWakeSchedules(b, id);
    assert.equal(activeWakes.length, 1);
    const expectedNextWake = new Date(Date.parse(b.now()) + 60_000).toISOString();
    assert.equal(activeWakes[0]!.next_wake_at, expectedNextWake);
    assert.equal(missionRow.next_wake_at, expectedNextWake);
    const tasks = b.app.store.listTeamTasks(teamId);
    assert.equal(tasks.length, 5);
    assert.ok(tasks.every((task) => task.status === "ready"));

    // 使命记忆线性 5 条且带结构化经验；索引在预算内。
    const entries = b.app.memory.store.listMemoryEntries(scopeId, { status: "active" });
    assert.equal(entries.length, 5);
    assert.ok(entries.every((entry) => entry.experience_json !== null));
    assert.deepEqual(
      entries.map((entry) => entry.title).sort(),
      ["长期经验 1", "长期经验 2", "长期经验 3", "长期经验 4", "长期经验 5"].sort(),
    );
    const index = b.app.memory.index({ kind: "owner" }, scopeId, { maxTokens: 1500 });
    assert.equal(index.entry_count, 5);
    assert.ok(index.token_estimate <= 1500);
    assert.ok(index.content.length <= 6000);
    assert.ok(index.content.includes("长期经验 1"));
    assert.ok(index.content.includes("长期经验 5"));

    // 预算仅 5 条 reserve 且均 settled。
    const ledger = b.app.store.listMissionUsageLedger(id);
    assert.equal(ledger.length, 5);
    assert.ok(ledger.every((row) => row.kind === "reserve" && row.status === "settled"));

    // stop 归档后 advance + tick 不再新增周期或调用 adapter。
    const stopped = await b.app.missions.stop(id, { reason: "长期运行验收结束" });
    assert.equal(stopped.mission.status, "archived");
    assert.equal(activeWakeSchedules(b, id).length, 0);
    b.advance(60_000);
    await b.app.missionWorker.tick();
    assert.equal(alpha.calls.length, 5);
    assert.equal(b.app.store.listMissionCycles(id).length, 5);
    assert.equal(b.app.store.getMission(id)!.status, "archived");
  });
});
