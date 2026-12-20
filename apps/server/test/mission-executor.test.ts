// CT4-BE-06：真实使命周期执行器集成测试（docs/CT4_SPEC.md §4.4、§6）。
// 真实 HTTP + 临时 dataDir + 脚本化 adapter（不触发真实 harness）；mission/team 定时器关闭，手动 tick()。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  ERROR_CODES,
  NxcError,
  missionContractSchema,
  type AdapterEvent,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
  type HarnessDescriptor,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import {
  computeNextWake,
  extractJsonValue,
  isUpstreamQuotaError,
  priorityToNumber,
  usageTotalTokens,
} from "../src/missions/executor.js";

const TOKEN = "test-token";
const roots: string[] = [];
const booted: AppHandle[] = [];

after(async () => {
  for (const app of booted) {
    try {
      await app.close();
    } catch {
      // 已关闭或句柄已释放时忽略。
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

type RunHandler = (input: AdapterRunInput) => AsyncIterable<AdapterEvent>;

/** 测试内脚本化适配器：按队列回放事件，不调用任何真实模型。 */
class ScriptedAdapter implements HarnessAdapter {
  readonly id = "scripted";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  readonly calls: AdapterRunInput[] = [];
  private readonly queue: RunHandler[] = [];

  enqueue(handler: RunHandler): void {
    this.queue.push(handler);
  }

  async describe(): Promise<HarnessDescriptor> {
    return {
      id: "scripted",
      name: "脚本化执行器",
      description: "测试注入：按队列回放事件，不调用任何真实模型",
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
      models: [{ id: "scripted-1", label: "Scripted 1", is_default: true }],
    };
  }

  run(input: AdapterRunInput): AdapterRun {
    this.calls.push(input);
    const handler = this.queue.shift();
    const events = handler === undefined ? unexpectedCall() : handler(input);
    return {
      events,
      cancel: async () => {
        // 脚本化事件不做实际取消；执行器超时/暂停路径由事件流自行结束。
      },
    };
  }
}

async function* unexpectedCall(): AsyncGenerator<AdapterEvent> {
  throw new Error("脚本队列为空：出现未预期的执行器调用");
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

function planHandler(
  plan: unknown,
  opts: { usageTotal?: number | null; fenced?: boolean } = {},
): RunHandler {
  return async function* (input: AdapterRunInput): AsyncGenerator<AdapterEvent> {
    yield { type: "harness.session", data: { harness_session_id: `scripted-${input.turn_id}` } };
    const json = JSON.stringify(plan);
    const delta = opts.fenced === false ? json : `\`\`\`json\n${json}\n\`\`\``;
    yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:text:0`, delta } };
    const total = opts.usageTotal === undefined ? 321 : opts.usageTotal;
    if (total !== null) yield usageEvent(total);
  };
}

function textHandler(text: string, usageTotal: number | null = null): RunHandler {
  return async function* (input: AdapterRunInput): AsyncGenerator<AdapterEvent> {
    yield { type: "harness.session", data: { harness_session_id: `scripted-${input.turn_id}` } };
    yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:text:0`, delta: text } };
    if (usageTotal !== null) yield usageEvent(usageTotal);
  };
}

function failingHandler(error: unknown): RunHandler {
  return async function* (input: AdapterRunInput): AsyncGenerator<AdapterEvent> {
    yield { type: "harness.session", data: { harness_session_id: `scripted-${input.turn_id}` } };
    yield {
      type: "item.text.delta",
      data: { item_id: `${input.turn_id}:text:0`, delta: "准备失败。" },
    };
    throw error;
  };
}

interface Booted {
  app: AppHandle;
  base: string;
  dir: string;
  now: () => string;
  advance: (ms: number) => void;
}

/** 临时 dataDir + 可控时钟；不传 adapter 时走默认（mock）适配器。 */
async function boot(adapter?: ScriptedAdapter, opts: { clockIso?: string } = {}): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct4-executor-"));
  roots.push(dir);
  let clockMs = Date.parse(opts.clockIso ?? "2026-12-19T00:00:00.000Z");
  const now = (): string => new Date(clockMs).toISOString();
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    adapter !== undefined ? [adapter] : undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false, service: { now }, worker: { now, leaseMs: 60_000 } },
      ct2: { decisions: { now }, budget: { now } },
      nxm: { memory: { now }, freshEyes: { now } },
      nxmAutomation: { startWorker: false, now },
      ct4: {
        lead: {
          harness: adapter !== undefined ? "scripted" : "mock",
          model: adapter !== undefined ? "scripted-1" : "mock-fast",
          effort: "low",
          permission_mode: "plan",
        },
        pollIntervalMs: 5,
      },
    },
  );
  booted.push(app);
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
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

const AGENT_DECIDES_WAKE = {
  mode: "agent_decides",
  min_cooldown_seconds: 0,
  interval_seconds: null,
  max_next_wake_days: 30,
  timezone: "UTC",
};

function missionContract(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "使命 Exec",
    purpose: "验证 CT4 真实周期执行器",
    objective: "跑通规划/应用/评估/预算",
    metrics: [{ name: "完成数", baseline: "0", target: "1", unit: null }],
    deadline: null,
    review_interval: null,
    wake_policy: AGENT_DECIDES_WAKE,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "collaborative_delegation",
    behavior_tendency: "faithful_executor",
    resource_strategy: "frontier",
    ...overrides,
  };
}

async function createMission(b: Booted, overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await api(b, "POST", "/api/v1/missions", missionContract(overrides));
  assert.equal(res.status, 201);
  return res.json.mission.id as string;
}

async function startMission(b: Booted, missionId: string): Promise<void> {
  const res = await api(b, "POST", `/api/v1/missions/${missionId}/start`, {});
  assert.equal(res.status, 200);
}

function eventsOf(b: Booted, missionId: string): Array<{ type: string; data: Json; cycle_id: string | null }> {
  return b.app.store.listMissionEvents(missionId, 0, 1000).map((row) => ({
    type: row.type,
    data: JSON.parse(row.data_json) as Json,
    cycle_id: row.cycle_id,
  }));
}

function checkpointsOf(b: Booted, missionId: string): Json[] {
  return b.app.store
    .listMissionCheckpoints(missionId)
    .map((row) => JSON.parse(row.state_json) as Json);
}

function checkpointByPhase(b: Booted, missionId: string, phase: string): Json | undefined {
  return checkpointsOf(b, missionId).find((cp) => cp.phase === phase);
}

function basePlan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    summary: "周期规划完成",
    assessment: { status: "on_track", progress_note: "正常推进", metric_updates: [] },
    tasks: [],
    decisions: [],
    budget_increase_request: null,
    memory_updates: [],
    next_wake_seconds: 120,
    complete: false,
    ...overrides,
  };
}

describe("CT4 MissionCycleExecutor（真实周期执行器）", () => {
  it("1. 规划提示词与成功周期：任务/决策/预算/记忆/事件/调度", async () => {
    const adapter = new ScriptedAdapter();
    const b = await boot(adapter);
    const id = await createMission(b);

    // 预置使命记忆条目，验证提示词携带记忆索引。
    const scopeId = `scope_mission_${id}`;
    b.app.memory.ensureScopeById(scopeId, {
      kind: "mission",
      owner: "owner",
      name: "使命：使命 Exec",
      access_policy: "granted",
    });
    b.app.memory.upsertEntry(
      { kind: "owner" },
      {
        scope_id: scopeId,
        type: "project",
        title: "历史索引标记",
        summary: "既有使命记忆",
        body_md: "# 既有记忆",
        tags: [],
        source_refs: [],
        idempotency_key: "pre-seed",
        change_reason: "test seed",
      },
    );
    await startMission(b, id);

    const plan = basePlan({
      summary: "首周期规划完成",
      tasks: [
        { key: "t1", title: "任务一", description: "实现模块一", priority: "high", depends_on: [], evidence_sources: ["契约目标"] },
        {
          key: "t2",
          title: "任务二",
          description: "依赖任务一",
          priority: "critical",
          depends_on: ["t1"],
          evidence_sources: ["契约目标"],
        },
      ],
      decisions: [
        {
          kind: "approval",
          title: "确认发布范围",
          background: "需要用户确认范围",
          why_now: "本周期需要决定",
          options: [{ id: "yes", label: "同意", description: "继续推进", estimated_impact: null }],
          recommended_option_id: "yes",
          risks: [],
          reversibility: "reversible",
          cost_impact_tokens: null,
        },
      ],
      budget_increase_request: { amount_tokens: 1000, reason: "增加研究预算" },
      memory_updates: [
        {
          type: "project",
          title: "项目约定",
          summary: "记录项目约定",
          body_md: "# 约定\n保持简洁",
          tags: ["test"],
        },
        {
          type: "feedback",
          title: "经验教训",
          summary: "记录结构化经验",
          body_md: "# 经验\n先验证再扩展",
          tags: ["lesson"],
          experience: {
            event: "周期一",
            reason: "验证方案",
            outcome: "有效",
            rule: "先小步验证",
            validation_status: "observed",
            confidence: 0.8,
          },
        },
      ],
      next_wake_seconds: 120,
      complete: false,
    });
    adapter.enqueue(planHandler(plan, { usageTotal: 321 }));

    await b.app.missionWorker.tick();

    // 提示词内容：标记 / 契约标题 / 团队 lead member id / 记忆索引。
    assert.equal(adapter.calls.length, 1);
    const prompt = adapter.calls[0]!.text;
    assert.ok(prompt.includes("NEXUSCORE_LEAD_PLAN_V1"));
    assert.ok(prompt.includes("使命 Exec"));
    assert.ok(prompt.includes("历史索引标记"));
    const missionRow = b.app.store.getMission(id)!;
    assert.ok(missionRow.team_id !== null);
    const teamDetail = b.app.teams.getTeamDetail(missionRow.team_id!);
    const leadMember = teamDetail.members.find((member) => member.role === "lead")!;
    assert.ok(leadMember !== undefined);
    assert.ok(prompt.includes(leadMember.id));

    // 周期 / 使命状态 / 下次唤醒。
    const cycles = b.app.store.listMissionCycles(id);
    assert.equal(cycles.length, 1);
    assert.equal(cycles[0]!.status, "completed");
    assert.ok((cycles[0]!.summary ?? "").startsWith("[normal] "));
    assert.equal(missionRow.status, "sleeping");
    assert.equal(
      missionRow.next_wake_at,
      new Date(Date.parse(b.now()) + 120_000).toISOString(),
    );

    // 检查点三阶段。
    const phases = checkpointsOf(b, id).map((cp) => cp.phase as string);
    assert.ok(phases.includes("planned"));
    assert.ok(phases.includes("applied"));
    assert.ok(phases.includes("assessed"));
    const appliedCp = checkpointByPhase(b, id, "applied")!;
    assert.equal((appliedCp.task_ids as string[]).length, 2);
    assert.equal(appliedCp.budget_decision_id !== null, true);
    assert.equal((appliedCp.memory_entry_ids as string[]).length, 2);

    // 团队任务板：2 个任务、依赖解析、默认 assignee = team lead member、优先级映射。
    const tasks = b.app.store.listTeamTasks(missionRow.team_id!);
    assert.equal(tasks.length, 2);
    assert.equal(tasks[0]!.title, "任务一");
    assert.equal(tasks[0]!.priority, 80);
    assert.equal(tasks[0]!.assignee_member_id, leadMember.id);
    assert.equal(tasks[1]!.priority, 100);
    assert.equal(tasks[1]!.assignee_member_id, leadMember.id);
    assert.deepEqual(JSON.parse(tasks[1]!.depends_on_json) as string[], [tasks[0]!.id]);

    // 事件。
    const events = eventsOf(b, id);
    const types = events.map((event) => event.type);
    assert.equal(types.filter((type) => type === "task.assigned").length, 2);
    assert.ok(types.filter((type) => type === "memory.updated").length >= 2);
    assert.equal(types.filter((type) => type === "decision.requested").length, 2);
    assert.ok(types.filter((type) => type === "budget.increase_requested").length >= 1);
    assert.ok(types.filter((type) => type === "cycle.checkpointed").length >= 3);
    assert.equal(types.filter((type) => type === "cycle.completed").length, 1);
    const wakeEvent = events.find((event) => event.type === "wake.scheduled");
    assert.ok(wakeEvent !== undefined);
    assert.equal(wakeEvent!.data.reason, "cycle_completed");
    assert.equal(wakeEvent!.data.next_wake_at, missionRow.next_wake_at);

    // 计划记忆：mission scope 落库且 experience 持久化。
    const entries = b.app.memory.store.listMemoryEntries(scopeId, { status: "active" });
    const lesson = entries.find((entry) => entry.title === "经验教训");
    assert.ok(lesson !== undefined);
    assert.ok(lesson!.experience_json !== null);
    assert.equal((JSON.parse(lesson!.experience_json!) as Json).rule, "先小步验证");

    // 决策：plan decision + budget_increase_request 各一条。
    const decisions = b.app.store.listDecisions(id);
    assert.equal(decisions.length, 2);
    const budgetDecision = decisions.find((row) => row.kind === "budget_increase")!;
    assert.ok(budgetDecision !== undefined);
    assert.equal(budgetDecision.cost_impact_tokens, 1000);
    const approvalDecision = decisions.find((row) => row.kind === "approval")!;
    assert.ok(approvalDecision !== undefined);
    assert.equal(approvalDecision.requested_by_agent_id, missionRow.lead_agent_id);

    // 预算台账：reserve 200000 → settle 321 provider；frontier 无上限。
    const ledger = b.app.store.listMissionUsageLedger(id);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.kind, "reserve");
    assert.equal(ledger[0]!.reserved_amount, 200_000);
    assert.equal(ledger[0]!.status, "settled");
    assert.equal(ledger[0]!.settled_amount, 321);
    assert.equal(ledger[0]!.source, "provider");
    assert.equal(b.app.missionBudget.getView(id).available_tokens, null);

    // B5：lead 行直指主控会话，不另开人；它带 mission_id，不漏普通列表。
    assert.equal(b.app.store.listMissionSessions(id).length, 1);
    assert.equal(leadMember.session_id, b.app.store.listMissionSessions(id)[0]!.id);
    assert.equal(b.app.store.listSessions().length, 0, "使命会话不该出现在普通列表");
  });

  it("2. lead_plan_invalid：非 JSON 输出 → cycle failed / 无任务 / 保守结算", async () => {
    const adapter = new ScriptedAdapter();
    const b = await boot(adapter);
    const id = await createMission(b, { wake_policy: INTERVAL_WAKE });
    await startMission(b, id);
    adapter.enqueue(textHandler("not json at all", null));

    await b.app.missionWorker.tick();

    const cycle = b.app.store.listMissionCycles(id)[0]!;
    assert.equal(cycle.status, "failed");
    const events = eventsOf(b, id);
    const failedEvent = events.find((event) => event.type === "cycle.failed")!;
    assert.ok(failedEvent !== undefined);
    assert.equal(failedEvent.data.reason, "lead_plan_invalid");
    const missionRow = b.app.store.getMission(id)!;
    assert.equal(missionRow.status, "sleeping");
    assert.equal(missionRow.next_wake_at, new Date(Date.parse(b.now()) + 60_000).toISOString());
    const wakeEvent = events.find((event) => event.type === "wake.scheduled");
    assert.ok(wakeEvent !== undefined);
    assert.equal(wakeEvent!.data.reason, "cycle_failed");
    assert.equal(
      b.app.store.listTeamTasks(missionRow.team_id!).length,
      0,
    );
    assert.equal(b.app.store.listDecisions(id).length, 0);
    assert.equal(
      b.app.memory.store.listMemoryEntries(`scope_mission_${id}`, { status: "active" }).length,
      0,
    );
    const ledger = b.app.store.listMissionUsageLedger(id);
    assert.equal(ledger.length, 2, "规划轮 + 一次格式修复轮，各自记账");
    assert.equal(ledger[0]!.status, "settled");
    assert.equal(ledger[0]!.settled_amount, 200_000);
    assert.equal(ledger[0]!.source, "unknown");
  });

  it("3a. 上游配额耗尽：HARNESS_BLOCKED → budget_blocked / budget.exhausted / cycle.failed", async () => {
    const adapter = new ScriptedAdapter();
    const b = await boot(adapter);
    const id = await createMission(b, { wake_policy: INTERVAL_WAKE });
    await startMission(b, id);
    adapter.enqueue(failingHandler(new NxcError(ERROR_CODES.HARNESS_BLOCKED, "quota exceeded")));

    await b.app.missionWorker.tick();

    const missionRow = b.app.store.getMission(id)!;
    assert.equal(missionRow.status, "budget_blocked");
    assert.equal(missionRow.next_wake_at, null);
    const events = eventsOf(b, id);
    const exhausted = events.find((event) => event.type === "budget.exhausted");
    assert.ok(exhausted !== undefined);
    assert.equal(exhausted!.data.reason, "upstream_quota");
    const failedEvent = events.find((event) => event.type === "cycle.failed")!;
    assert.ok(failedEvent !== undefined);
    assert.equal(failedEvent.data.reason, "upstream_quota");
    assert.equal(events.some((event) => event.type === "wake.scheduled"), false);
    assert.equal(
      b.app.store.listSchedules(id).some((schedule) => schedule.next_wake_at !== null),
      false,
    );
    const ledger = b.app.store.listMissionUsageLedger(id);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.status, "settled");
    assert.equal(ledger[0]!.settled_amount, 200_000);
    assert.equal(ledger[0]!.source, "unknown");
    assert.equal(b.app.store.listTeamTasks(missionRow.team_id!).length, 0);
    assert.equal(b.app.store.listDecisions(id).length, 0);
  });

  it("3b. 普通失败：HARNESS_EXEC_FAILED boom → sleeping + 有下次唤醒", async () => {
    const adapter = new ScriptedAdapter();
    const b = await boot(adapter);
    const id = await createMission(b, { wake_policy: INTERVAL_WAKE });
    await startMission(b, id);
    adapter.enqueue(failingHandler(new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, "boom")));

    await b.app.missionWorker.tick();

    const missionRow = b.app.store.getMission(id)!;
    assert.equal(missionRow.status, "sleeping");
    assert.equal(missionRow.next_wake_at, new Date(Date.parse(b.now()) + 60_000).toISOString());
    const events = eventsOf(b, id);
    const failedEvent = events.find((event) => event.type === "cycle.failed")!;
    assert.ok(failedEvent !== undefined);
    assert.equal(failedEvent.data.reason, "lead_turn_failed");
    assert.equal(events.some((event) => event.type === "budget.exhausted"), false);
    const wakeEvent = events.find((event) => event.type === "wake.scheduled");
    assert.ok(wakeEvent !== undefined);
    assert.equal(wakeEvent!.data.reason, "cycle_failed");
    const ledger = b.app.store.listMissionUsageLedger(id);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.status, "settled");
    assert.equal(ledger[0]!.settled_amount, 200_000);
    assert.equal(ledger[0]!.source, "unknown");
  });

  it("4. 预算不足（reserve 失败）：不调用模型、budget_blocked、cycle failed budget_exceeded", async () => {
    const adapter = new ScriptedAdapter();
    const b = await boot(adapter);
    const id = await createMission(b, {
      resource_strategy: "lean",
      wake_policy: INTERVAL_WAKE,
    });
    await startMission(b, id);
    b.app.missionBudget.patchConfig(id, { hard_limit_tokens: 100 });
    adapter.enqueue(planHandler(basePlan()));

    await b.app.missionWorker.tick();

    assert.equal(adapter.calls.length, 0);
    const missionRow = b.app.store.getMission(id)!;
    assert.equal(missionRow.status, "budget_blocked");
    assert.equal(missionRow.next_wake_at, null);
    const cycle = b.app.store.listMissionCycles(id)[0]!;
    assert.equal(cycle.status, "failed");
    const events = eventsOf(b, id);
    assert.ok(events.some((event) => event.type === "budget.exhausted"));
    const failedEvent = events.find((event) => event.type === "cycle.failed")!;
    assert.ok(failedEvent !== undefined);
    assert.equal(failedEvent.data.reason, "budget_exceeded");
    assert.equal(events.some((event) => event.type === "task.assigned"), false);
    assert.equal(events.some((event) => event.type === "decision.requested"), false);
    assert.equal(events.some((event) => event.type === "memory.updated"), false);
    assert.equal(b.app.store.listTeamTasks(missionRow.team_id!).length, 0);
    assert.equal(b.app.store.listDecisions(id).length, 0);
    assert.equal(
      b.app.memory.store.listMemoryEntries(`scope_mission_${id}`, { status: "active" }).length,
      0,
    );
    assert.equal(b.app.store.listMissionUsageLedger(id).length, 0);
  });

  it("5. 重复 tick 幂等 / 推进时钟开启第二周期且复用 lead 会话与团队", async () => {
    const adapter = new ScriptedAdapter();
    const b = await boot(adapter);
    const id = await createMission(b);
    await startMission(b, id);

    const plan1 = basePlan({
      tasks: [{ key: "t1", title: "任务一", description: "首个任务" }],
      memory_updates: [
        { type: "project", title: "记忆一", summary: "摘要", body_md: "# 内容", tags: [] },
      ],
      next_wake_seconds: 60,
    });
    adapter.enqueue(planHandler(plan1, { usageTotal: 100 }));
    await b.app.missionWorker.tick();

    const leadId = b.app.store.getMission(id)!.lead_agent_id!;
    const sessionsAfter1 = b.app.store.listMissionSessions(id);
    // B5：主控本人就是 lead，只有一个使命会话。
    assert.equal(sessionsAfter1.length, 1);
    const leadSessionId = b.app.store.listAgentBindings(leadId)[0]!.session_id!;
    assert.equal(b.app.store.listAgentBindings(leadId).length, 1);
    assert.equal(b.app.store.listTeams(leadSessionId).length, 1);
    assert.equal(b.app.store.listMissionCycles(id).length, 1);
    assert.equal(b.app.store.listTeamTasks(b.app.store.getMission(id)!.team_id!).length, 1);

    // 不推进时钟再次 tick：无新周期/新任务/新决策/新模型调用。
    await b.app.missionWorker.tick();
    assert.equal(adapter.calls.length, 1);
    assert.equal(b.app.store.listMissionCycles(id).length, 1);
    assert.equal(b.app.store.listTeamTasks(b.app.store.getMission(id)!.team_id!).length, 1);
    assert.equal(b.app.store.listDecisions(id).length, 0);

    // 推进时钟到下次唤醒 → 第二周期（空任务计划），复用 lead 会话/binding/team。
    b.advance(60_000);
    adapter.enqueue(planHandler(basePlan({ summary: "第二周期", next_wake_seconds: 60 }), { usageTotal: 50 }));
    await b.app.missionWorker.tick();

    assert.equal(adapter.calls.length, 2);
    const cycles = b.app.store.listMissionCycles(id);
    assert.equal(cycles.length, 2);
    assert.equal(cycles[1]!.status, "completed");
    const missionRow = b.app.store.getMission(id)!;
    assert.equal(missionRow.status, "sleeping");
    assert.equal(b.app.store.listMissionSessions(id).length, 1);
    assert.equal(b.app.store.listAgentBindings(leadId).length, 1);
    assert.equal(b.app.store.listTeams(leadSessionId).length, 1);
    assert.equal(b.app.store.listTeamTasks(missionRow.team_id!).length, 1);
    assert.equal(b.app.store.listDecisions(id).length, 0);
    const ledger = b.app.store.listMissionUsageLedger(id);
    assert.equal(ledger.length, 2);
    assert.deepEqual(
      ledger.map((row) => row.settled_amount),
      [100, 50],
    );
    assert.ok(ledger.every((row) => row.status === "settled"));
  });

  it("6a. on_target=complete + complete:true → 完成使命、取消 schedule、mission.completed", async () => {
    const adapter = new ScriptedAdapter();
    const b = await boot(adapter);
    const id = await createMission(b, {
      completion_policy: { on_target: "complete", on_behind: "replan", on_deadline: "report" },
    });
    await startMission(b, id);
    adapter.enqueue(
      planHandler(basePlan({ summary: "目标达成", complete: true, assessment: { status: "achieved", progress_note: "达成", metric_updates: [{ name: "完成数", current: "1" }] }, next_wake_seconds: 300 }), {
        usageTotal: 10,
      }),
    );

    await b.app.missionWorker.tick();

    const missionRow = b.app.store.getMission(id)!;
    assert.equal(missionRow.status, "completed");
    assert.equal(missionRow.next_wake_at, null);
    const cycle = b.app.store.listMissionCycles(id)[0]!;
    assert.equal(cycle.status, "completed");
    assert.ok((cycle.summary ?? "").startsWith("[mission_completed] "));
    const events = eventsOf(b, id);
    const completed = events.find((event) => event.type === "mission.completed");
    assert.ok(completed !== undefined);
    assert.equal(completed!.data.reason, "target_achieved");
    assert.equal(
      b.app.store.listSchedules(id).filter((schedule) => schedule.status === "active").length,
      0,
    );
  });

  it("6b. on_target=maintain + assessment=achieved → sleeping + 下次唤醒", async () => {
    const adapter = new ScriptedAdapter();
    const b = await boot(adapter);
    const id = await createMission(b, {
      completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    });
    await startMission(b, id);
    adapter.enqueue(
      planHandler(
        basePlan({
          summary: "保持达成",
          assessment: { status: "achieved", progress_note: "已达成", metric_updates: [{ name: "完成数", current: "1" }] },
          next_wake_seconds: 120,
        }),
        { usageTotal: 10 },
      ),
    );

    await b.app.missionWorker.tick();

    const missionRow = b.app.store.getMission(id)!;
    const expectedNext = new Date(Date.parse(b.now()) + 480_000).toISOString(); // B12 maintain 真降频 4 倍
    assert.equal(missionRow.status, "sleeping");
    assert.equal(missionRow.next_wake_at, expectedNext);
    const cycle = b.app.store.listMissionCycles(id)[0]!;
    assert.ok((cycle.summary ?? "").startsWith("[maintain] "));
    const active = b.app.store
      .listSchedules(id)
      .filter((schedule) => schedule.kind === "wake" && schedule.status === "active");
    assert.equal(active.length, 1);
    assert.equal(active[0]!.next_wake_at, expectedNext);
    assert.equal(eventsOf(b, id).some((event) => event.type === "mission.completed"), false);
  });

  it("7a. on_behind=request_budget + at_risk + budget_increase_request → budget_request 决策", async () => {
    const adapter = new ScriptedAdapter();
    const b = await boot(adapter);
    const id = await createMission(b, {
      completion_policy: { on_target: "maintain", on_behind: "request_budget", on_deadline: "report" },
    });
    await startMission(b, id);
    adapter.enqueue(
      planHandler(
        basePlan({
          summary: "进度落后需增额",
          assessment: { status: "at_risk", progress_note: "落后", metric_updates: [] },
          budget_increase_request: { amount_tokens: 5000, reason: "追赶进度" },
          next_wake_seconds: 120,
        }),
        { usageTotal: 10 },
      ),
    );

    await b.app.missionWorker.tick();

    const assessed = checkpointByPhase(b, id, "assessed")!;
    assert.equal(assessed.outcome, "budget_request");
    const decisions = b.app.store.listDecisions(id, { status: "pending" });
    const budgetDecision = decisions.find((row) => row.kind === "budget_increase");
    assert.ok(budgetDecision !== undefined);
    assert.equal(budgetDecision!.cost_impact_tokens, 5000);
    assert.ok(eventsOf(b, id).some((event) => event.type === "budget.increase_requested"));
    const missionRow = b.app.store.getMission(id)!;
    assert.equal(missionRow.status, "sleeping");
    assert.equal(missionRow.next_wake_at, new Date(Date.parse(b.now()) + 120_000).toISOString());
  });

  it("7b. on_behind=replan + at_risk 无增额 → outcome replan、无增额决策", async () => {
    const adapter = new ScriptedAdapter();
    const b = await boot(adapter);
    const id = await createMission(b, {
      completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    });
    await startMission(b, id);
    adapter.enqueue(
      planHandler(
        basePlan({
          summary: "落后后重规划",
          assessment: { status: "at_risk", progress_note: "落后", metric_updates: [] },
          next_wake_seconds: 120,
        }),
        { usageTotal: 10 },
      ),
    );

    await b.app.missionWorker.tick();

    assert.equal(checkpointByPhase(b, id, "assessed")!.outcome, "replan");
    assert.equal(b.app.store.listDecisions(id).length, 0);
    assert.equal(eventsOf(b, id).some((event) => event.type === "budget.increase_requested"), false);
    assert.equal(b.app.store.getMission(id)!.status, "sleeping");
  });

  it("7c. on_target=expand_or_complete + achieved → 创建「扩展目标」approval 决策", async () => {
    const adapter = new ScriptedAdapter();
    const b = await boot(adapter);
    const id = await createMission(b, {
      completion_policy: { on_target: "expand_or_complete", on_behind: "replan", on_deadline: "report" },
    });
    await startMission(b, id);
    adapter.enqueue(
      planHandler(
        basePlan({
          summary: "目标已达成待决定",
          assessment: { status: "achieved", progress_note: "达成", metric_updates: [{ name: "完成数", current: "1" }] },
          next_wake_seconds: 120,
        }),
        { usageTotal: 10 },
      ),
    );

    await b.app.missionWorker.tick();

    assert.equal(checkpointByPhase(b, id, "assessed")!.outcome, "expand_decision");
    const decisions = b.app.store.listDecisions(id, { status: "pending" });
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0]!.kind, "approval");
    assert.ok(decisions[0]!.title.includes("扩展目标"));
    assert.equal(b.app.store.getMission(id)!.status, "waiting_approval"); // B12 等决策不排唤醒，回复本身触发
    assert.equal(b.app.store.getMission(id)!.next_wake_at, null);
  });

  it("7d. deadline 已过 + on_deadline=request_extension + 未达成 → 创建「延长」contract_change 决策", async () => {
    const adapter = new ScriptedAdapter();
    const b = await boot(adapter);
    const id = await createMission(b, {
      deadline: "2026-12-18T00:00:00.000Z",
      completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "request_extension" },
    });
    await startMission(b, id);
    adapter.enqueue(planHandler(basePlan({ summary: "到期未达成", next_wake_seconds: 120 }), { usageTotal: 10 }));

    await b.app.missionWorker.tick();

    assert.equal(checkpointByPhase(b, id, "assessed")!.outcome, "extension_decision");
    const decisions = b.app.store.listDecisions(id, { status: "pending" });
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0]!.kind, "contract_change");
    assert.ok(decisions[0]!.title.includes("延长"));
    assert.equal(b.app.store.getMission(id)!.status, "waiting_approval");
  });

  it("8. 计划语义校验拒绝：依赖环 / 未知 assignee / 重复 key / 无效决策", async () => {
    const cases: Array<{ name: string; plan: Record<string, unknown> }> = [
      {
        name: "依赖环",
        plan: basePlan({
          tasks: [
            { key: "a", title: "A", description: "A 描述", depends_on: ["b"] },
            { key: "b", title: "B", description: "B 描述", depends_on: ["a"] },
          ],
        }),
      },
      {
        name: "未知 assignee",
        plan: basePlan({
          tasks: [
            { key: "a", title: "A", description: "A 描述", assignee_member_id: "ghost-member" },
          ],
        }),
      },
      {
        name: "重复 key",
        plan: basePlan({
          tasks: [
            { key: "a", title: "A1", description: "A1 描述" },
            { key: "a", title: "A2", description: "A2 描述" },
          ],
        }),
      },
      {
        name: "无效决策",
        plan: basePlan({
          decisions: [{ kind: "not_a_kind", title: "无效决策" }],
        }),
      },
    ];

    for (const testCase of cases) {
      const adapter = new ScriptedAdapter();
      const b = await boot(adapter);
      const id = await createMission(b, { wake_policy: INTERVAL_WAKE });
      await startMission(b, id);
      adapter.enqueue(planHandler(testCase.plan, { usageTotal: 10 }));

      await b.app.missionWorker.tick();

      const cycle = b.app.store.listMissionCycles(id)[0]!;
      assert.equal(cycle.status, "failed", testCase.name);
      const events = eventsOf(b, id);
      const failedEvent = events.find((event) => event.type === "cycle.failed")!;
      assert.ok(failedEvent !== undefined, testCase.name);
      assert.equal(failedEvent!.data.reason, "lead_plan_invalid", testCase.name);
      const missionRow = b.app.store.getMission(id)!;
      assert.equal(missionRow.status, "sleeping", testCase.name);
      assert.equal(b.app.store.listTeamTasks(missionRow.team_id!).length, 0, testCase.name);
      assert.equal(b.app.store.listDecisions(id).length, 0, testCase.name);
      assert.equal(
        b.app.memory.store.listMemoryEntries(`scope_mission_${id}`, { status: "active" }).length,
        0,
        testCase.name,
      );
      assert.equal(
        events.some((event) => event.type === "task.assigned"),
        false,
        testCase.name,
      );
    }
  });

  it("9. 暂停中断：模型轮次期间 pause → 不落计划实体、mission 保持 paused、cycle cancelled", async () => {
    const adapter = new ScriptedAdapter();
    const b = await boot(adapter);
    const id = await createMission(b);
    await startMission(b, id);

    const plan = basePlan({
      tasks: [{ key: "t1", title: "任务一", description: "不应创建" }],
      decisions: [
        {
          kind: "approval",
          title: "不应创建",
          background: "b",
          why_now: "w",
          options: [],
          risks: [],
          reversibility: "reversible",
        },
      ],
      memory_updates: [
        { type: "project", title: "不应写入", summary: "s", body_md: "# b", tags: [] },
      ],
    });
    adapter.enqueue(async function* (input: AdapterRunInput): AsyncGenerator<AdapterEvent> {
      await b.app.missions.pause(id, { reason: "用户暂停" });
      yield { type: "harness.session", data: { harness_session_id: `scripted-${input.turn_id}` } };
      yield {
        type: "item.text.delta",
        data: {
          item_id: `${input.turn_id}:text:0`,
          delta: `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``,
        },
      };
      yield usageEvent(100);
    });

    await b.app.missionWorker.tick();

    const missionRow = b.app.store.getMission(id)!;
    assert.equal(missionRow.status, "paused");
    const cycle = b.app.store.listMissionCycles(id)[0]!;
    assert.equal(cycle.status, "cancelled");
    const events = eventsOf(b, id);
    assert.ok(events.some((event) => event.type === "cycle.cancelled"));
    assert.equal(events.some((event) => event.type === "cycle.completed"), false);
    assert.equal(events.some((event) => event.type === "task.assigned"), false);
    assert.equal(b.app.store.listTeamTasks(missionRow.team_id!).length, 0);
    assert.equal(b.app.store.listDecisions(id).length, 0);
    assert.equal(
      b.app.memory.store.listMemoryEntries(`scope_mission_${id}`, { status: "active" }).length,
      0,
    );
  });

  it("10. 辅助函数：usageTotalTokens / extractJsonValue / priorityToNumber / isUpstreamQuotaError / computeNextWake", () => {
    // usageTotalTokens
    assert.equal(usageTotalTokens('{"total_tokens":321}'), 321);
    // B2-4：推理是 output 的子集，旧预期 17 是把推理重复加了一遍。
    assert.equal(
      usageTotalTokens('{"input_tokens":10,"output_tokens":5,"reasoning_tokens":2}'),
      15,
    );
    assert.equal(usageTotalTokens("{}"), null);
    assert.equal(usageTotalTokens("not-json"), null);
    assert.equal(usageTotalTokens(null), null);

    // extractJsonValue：取最后一个代码块；否则整段 trim。
    const fenced = '说明\n```json\n{"a":1}\n```\n中间\n```\n{"b":2}\n```\n';
    assert.deepEqual(extractJsonValue(fenced), { b: 2 });
    assert.deepEqual(extractJsonValue('  {"x":1}  '), { x: 1 });
    assert.throws(() => extractJsonValue("not json"));

    // priorityToNumber
    assert.equal(priorityToNumber("low"), 10);
    assert.equal(priorityToNumber("medium"), 50);
    assert.equal(priorityToNumber("high"), 80);
    assert.equal(priorityToNumber("critical"), 100);

    // isUpstreamQuotaError
    assert.equal(isUpstreamQuotaError(new NxcError(ERROR_CODES.HARNESS_BLOCKED, "x")), true);
    assert.equal(
      isUpstreamQuotaError(new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, "rate limit reached")),
      true,
    );
    assert.equal(
      isUpstreamQuotaError(new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, "额度不足")),
      true,
    );
    assert.equal(
      isUpstreamQuotaError(new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, "HTTP 429")),
      true,
    );
    assert.equal(isUpstreamQuotaError(new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, "boom")), false);
    assert.equal(isUpstreamQuotaError({ code: ERROR_CODES.HARNESS_BLOCKED, message: "x" }), true);
    assert.equal(isUpstreamQuotaError(null), false);
    assert.equal(isUpstreamQuotaError("quota"), false);

    // computeNextWake
    const makeContract = (wakePolicy: Record<string, unknown>) =>
      missionContractSchema.parse(
        missionContract({ wake_policy: { ...AGENT_DECIDES_WAKE, ...wakePolicy } }),
      );
    const nowMs = Date.parse("2026-01-01T00:00:00.000Z");

    const manual = computeNextWake(makeContract({ mode: "manual_only" }), nowMs, 120);
    assert.deepEqual(manual, { next: null, intervalSeconds: null });

    const interval = computeNextWake(
      makeContract({ mode: "interval", min_cooldown_seconds: 10, interval_seconds: 60 }),
      nowMs,
      999,
    );
    assert.deepEqual(interval, {
      next: new Date(nowMs + 60_000).toISOString(),
      intervalSeconds: 60,
    });

    const agentDecides = computeNextWake(makeContract({ mode: "agent_decides" }), nowMs, 120);
    assert.deepEqual(agentDecides, {
      next: new Date(nowMs + 120_000).toISOString(),
      intervalSeconds: 0,
    });

    const agentDefault = computeNextWake(
      makeContract({ mode: "agent_decides", min_cooldown_seconds: 60 }),
      nowMs,
      null,
    );
    assert.deepEqual(agentDefault, {
      next: new Date(nowMs + 3600_000).toISOString(),
      intervalSeconds: 60,
    });

    const clampedInterval = computeNextWake(
      makeContract({
        mode: "interval",
        min_cooldown_seconds: 0,
        interval_seconds: 200_000,
        max_next_wake_days: 1,
      }),
      nowMs,
      0,
    );
    assert.deepEqual(clampedInterval, {
      next: new Date(nowMs + 86_400_000).toISOString(),
      intervalSeconds: 200_000,
    });

    const clampedAgent = computeNextWake(
      makeContract({ mode: "agent_decides", max_next_wake_days: 1 }),
      nowMs,
      200_000,
    );
    assert.deepEqual(clampedAgent, {
      next: new Date(nowMs + 86_400_000).toISOString(),
      intervalSeconds: 0,
    });
  });

  it("11. mock 适配器 LEAD 标记：默认真实 executor + mock 输出最小合法计划完成周期", async () => {
    const b = await boot();
    const id = await createMission(b);
    await startMission(b, id);

    await b.app.missionWorker.tick();

    const missionRow = b.app.store.getMission(id)!;
    assert.equal(missionRow.status, "sleeping");
    const cycle = b.app.store.listMissionCycles(id)[0]!;
    assert.equal(cycle.status, "completed");
    assert.ok((cycle.summary ?? "").startsWith("[normal] 模拟规划完成"));
    assert.equal(
      missionRow.next_wake_at,
      new Date(Date.parse(b.now()) + 3600_000).toISOString(),
    );
    const ledger = b.app.store.listMissionUsageLedger(id);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.status, "settled");
    assert.equal(ledger[0]!.source, "simulated"); // A1：mock 的数字不许进台账冒充官方用量
    assert.ok((ledger[0]!.settled_amount ?? 0) > 0);
  });
});
