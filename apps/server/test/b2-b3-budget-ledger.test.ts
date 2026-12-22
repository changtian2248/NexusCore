// B2/B3：用量口径、全局账本、唯一预算闸。
//
// 对端类型说清（规矩 2/5）：这里是脚本化假执行器 + 构造事件，证明的是
// NexusCore 自己的闸和账，证明不了各家真实用量语义。A2 探针只有零成本
// 失败样本（用量全 0），所以事件形状按适配器代码构造并在每条里标明；
// 真实链路对账等 A19 的额度授权，不许拿这里的绿冒充端到端。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  cacheHitRate,
  effectiveInputTokens,
  normalizedUsageTotals,
  totalFromUsage,
  type AdapterEvent,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
  type HarnessDescriptor,
  type QuotaSupply,
  type Usage,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { listReceipts, periodWindow } from "../src/budget/ledger.js";
import { UsageAccumulator } from "../src/budget/usage.js";
import { ledgerSummary } from "../src/budget/views.js";

const TOKEN = "test-token";
const roots: string[] = [];
const booted: AppHandle[] = [];

after(async () => {
  for (const app of booted) await app.close().catch(() => undefined);
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type RunHandler = (input: AdapterRunInput) => AsyncIterable<AdapterEvent>;

class ScriptedAdapter implements HarnessAdapter {
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  readonly calls: AdapterRunInput[] = [];
  private readonly queue: RunHandler[] = [];
  constructor(readonly id = "scripted") {}
  enqueue(handler: RunHandler): void {
    this.queue.push(handler);
  }
  async describe(): Promise<HarnessDescriptor> {
    return {
      id: this.id,
      name: "脚本化执行器",
      description: "测试注入：按队列回放构造事件，不调用真实模型",
      installed: true,
      version: "1.0.0",
      auth_state: "configured",
      availability: "ready",
      unavailable_reason: null,
      capabilities: {
        streaming: true, resume: true, cancel: true, models: true,
        slots: false, profiles: false,
        permission_modes: ["default", "plan"], efforts: ["low", "medium", "high"],
      },
      models: [{ id: "scripted-1", label: "Scripted 1", is_default: true }],
    };
  }
  run(input: AdapterRunInput): AdapterRun {
    this.calls.push(input);
    const handler = this.queue.shift();
    const events = handler === undefined
      ? (async function* (): AsyncGenerator<AdapterEvent> { throw new Error("脚本队列为空"); })()
      : handler(input);
    return { events, cancel: async () => undefined };
  }
}

function usage(partial: Partial<Usage>): Usage {
  return {
    input_tokens: null, output_tokens: null, cache_read_tokens: null,
    cache_write_tokens: null, reasoning_tokens: null, total_tokens: null,
    source: "provider", final: true, ...partial,
  };
}

function textThenUsage(text: string, u: Usage | null): RunHandler {
  return async function* (input) {
    yield { type: "harness.session", data: { harness_session_id: `s-${input.turn_id}` } };
    yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:text:0`, delta: text } };
    if (u !== null) yield { type: "usage", data: { usage: u } };
  };
}

interface Booted {
  app: AppHandle;
  base: string;
  adapter: ScriptedAdapter;
  advance: (ms: number) => void;
  now: () => string;
}

async function boot(options: { quotaSupply?: QuotaSupply; adapterId?: string } = {}): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-b23-"));
  roots.push(dir);
  let clockMs = Date.parse("2026-12-21T00:00:00.000Z"); // 周一
  const now = (): string => new Date(clockMs).toISOString();
  const adapter = new ScriptedAdapter(options.adapterId ?? "scripted");
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    [adapter],
    {
      ...(options.quotaSupply ? { quotaSupply: options.quotaSupply } : {}),
      teams: { startWorker: false, worker: { backoffBaseMs: 0, now } },
      missions: { startWorker: false, service: { now }, worker: { now, leaseMs: 60_000 } },
      ct2: { decisions: { now }, budget: { now } },
      nxm: { memory: { now }, freshEyes: { now } },
      nxmAutomation: { startWorker: false, now, defaultHarness: adapter.id },
      ct4: {
        lead: { harness: adapter.id, model: "scripted-1", effort: "low", permission_mode: "plan" },
        leadPlanReserveTokens: 1000,
        pollIntervalMs: 5,
      },
    },
  );
  // C10：假适配器借真执行器 id，像用户放宽那样切兼容（闸在 c10 测试里真测）。
  app.memoryTakeover.patchSettings({ default_mode: "compat" });
  booted.push(app);
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return {
    app, adapter, now,
    base: `http://127.0.0.1:${address.port}`,
    advance: (ms) => { clockMs += ms; },
  };
}

async function api(
  b: Booted, method: string, path: string,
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

async function makeSession(b: Booted, title = "会话"): Promise<string> {
  const res = await api(b, "POST", "/api/v1/sessions", { body: { harness: b.adapter.id, title } });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.session.id as string;
}

async function makeTeam(b: Booted) {
  const parent = await makeSession(b, "parent");
  const created = await api(b, "POST", "/api/v1/teams", {
    body: {
      name: "预算队", parent_session_id: parent,
      lead: { name: "lead", harness_id: b.adapter.id, model: "scripted-1" },
      members: [{ name: "甲", harness_id: b.adapter.id, model: "scripted-1" }],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const members = created.json.members as Json[];
  const workspace = mkdtempSync(join(tmpdir(), "nexuscore-b23-ws-"));
  roots.push(workspace);
  for (const member of members) {
    const row = b.app.store.getTeamMember(member.id as string);
    if (row) b.app.store.updateSession(row.session_id, { workspace_path: workspace });
  }
  return {
    teamId: created.json.team.id as string,
    leadId: members[0].id as string,
    jiaId: members[1].id as string,
    jiaSession: b.app.store.getTeamMember(members[1].id as string)!.session_id,
    parent,
  };
}

async function createMission(b: Booted, overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await api(b, "POST", "/api/v1/missions", {
    body: {
      title: "使命 B3", purpose: "验证预算链", objective: "团队消耗进使命池",
      deadline: null, review_interval: null,
      wake_policy: { mode: "interval", min_cooldown_seconds: 0, interval_seconds: 60, max_next_wake_days: 30, timezone: "UTC" },
      completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
      decision_authority: "collaborative_delegation",
      behavior_tendency: "faithful_executor",
      resource_strategy: "lean",
      ...overrides,
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const id = res.json.mission.id as string;
  const started = await api(b, "POST", `/api/v1/missions/${id}/start`, { body: {} });
  assert.equal(started.status, 200);
  return id;
}

function planHandler(tasks: unknown[] = [], usageTotal = 1000): RunHandler {
  const plan = {
    schema_version: 1, summary: "规划完成",
    assessment: { status: "on_track", progress_note: "推进", metric_updates: [] },
    tasks, decisions: [], budget_increase_request: null, memory_updates: [],
    next_wake_seconds: 3600, complete: false,
  };
  return textThenUsage("```json\n" + JSON.stringify(plan) + "\n```",
    usage({ input_tokens: usageTotal, output_tokens: 0, total_tokens: usageTotal }));
}

async function waitTurn(b: Booted, sessionId: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    const turn = b.app.store.latestTurn(sessionId);
    if (turn !== undefined && turn.status !== "running") return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("轮次迟迟未结束");
}

/* ───────────────────────── B2 口径（构造事件，形状按适配器代码） ───────────────────────── */

describe("B2 用量口径", () => {
  it("DSH 十步各一百万后超时：账上一千万不是一百万（B2-1）", () => {
    const acc = new UsageAccumulator("dsh");
    for (let i = 0; i < 10; i += 1) {
      acc.push(usage({ input_tokens: 900_000, output_tokens: 100_000, total_tokens: 1_000_000, final: false, event_id: `step:${i}` }));
    }
    const merged = acc.merged();
    assert.equal(merged.total_tokens, 10_000_000);
    assert.equal(merged.partial, true, "没等到 final，数字是下限");
  });

  it("DSH final 到了以累计为准，增量不再叠加；重复步 id 只记一遍", () => {
    const acc = new UsageAccumulator("dsh");
    acc.push(usage({ input_tokens: 100, output_tokens: 10, total_tokens: 110, final: false, event_id: "s:1" }));
    acc.push(usage({ input_tokens: 100, output_tokens: 10, total_tokens: 110, final: false, event_id: "s:1" }));
    acc.push(usage({ input_tokens: 200, output_tokens: 20, total_tokens: 220, final: false, event_id: "s:2" }));
    assert.equal(acc.merged().total_tokens, 330);
    acc.push(usage({ input_tokens: 300, output_tokens: 30, total_tokens: 330, final: true }));
    assert.equal(acc.merged().total_tokens, 330, "final 不是第十一步");
    assert.equal(acc.merged().partial, false);
  });

  it("Antigravity 累计快照取最新，求和就是重复计数", () => {
    const acc = new UsageAccumulator("antigravity");
    acc.push(usage({ input_tokens: 100, output_tokens: 10, total_tokens: 110, final: false }));
    acc.push(usage({ input_tokens: 300, output_tokens: 30, total_tokens: 330, final: false }));
    acc.push(usage({ input_tokens: 100, output_tokens: 10, total_tokens: 110, final: false })); // 重放旧行
    assert.equal(acc.merged().total_tokens, 330);
  });

  it("Codex 本轮累计快照取最新，重推和重放旧帧都不双记（A9）", () => {
    // A9 后适配器拿 tokenUsage.total 减轮次基线，发的是本轮累计快照，
    // 不再是每步 last。账本取最新；求和会把多步轮次记爆。
    const acc = new UsageAccumulator("codex");
    const snap1 = usage({ input_tokens: 1000, cache_read_tokens: 800, output_tokens: 100, reasoning_tokens: 60, total_tokens: 1100, final: false });
    acc.push(snap1);
    acc.push(snap1);
    acc.push(usage({ input_tokens: 3000, cache_read_tokens: 2300, output_tokens: 300, reasoning_tokens: 150, total_tokens: 3300, final: false }));
    acc.push(snap1); // 重放旧帧不许把账改小
    assert.equal(acc.merged().total_tokens, 3300);
  });

  it("Claude Code total 为 null 时按 Anthropic 口径推导并标 derived（B2-2）", () => {
    const u = usage({ input_tokens: 1000, cache_read_tokens: 5000, cache_write_tokens: 500, output_tokens: 300 });
    const total = totalFromUsage(u, "claude-code");
    assert.equal(total.total_tokens, 6800);
    assert.equal(total.total_source, "derived");
    // 缓存命中率分母是有效输入（input 不含缓存时要加回去）。
    assert.ok(Math.abs((cacheHitRate(u, "claude-code") ?? 0) - 5000 / 6500) < 1e-9);
    // OpenAI 风格 input 含缓存，分母就是 input；未登记执行器包含关系未知就给 null。
    assert.equal(cacheHitRate(usage({ input_tokens: 1000, cache_read_tokens: 800 }), "codex"), 0.8);
    assert.equal(cacheHitRate(usage({ input_tokens: 1000, cache_read_tokens: 800 }), "unknown-harness"), null);
    // D21-08 真实样本对齐：dsh/mcode 为 Anthropic 口径（input 不含缓存），hermes 为 OpenAI 口径（input 含缓存），
    // antigravity 1.6.1 原始 total=in+out 不含 cache_read，需经 normalizedUsageTotals 统一可比总量。
    assert.ok(Math.abs((cacheHitRate(usage({ input_tokens: 1000, cache_read_tokens: 800 }), "dsh") ?? 0) - 800 / 1800) < 1e-9);
    assert.ok(Math.abs((cacheHitRate(usage({ input_tokens: 1000, cache_read_tokens: 800 }), "mcode") ?? 0) - 800 / 1800) < 1e-9);
    assert.equal(cacheHitRate(usage({ input_tokens: 47709, cache_read_tokens: 39424, output_tokens: 458, total_tokens: 48167 }), "hermes"), 39424 / 47709);
    const agySample = usage({ input_tokens: 2920, cache_read_tokens: 11846, output_tokens: 73, reasoning_tokens: 59, total_tokens: 2993 });
    assert.equal(effectiveInputTokens(agySample, "antigravity"), 14766);
    assert.ok(Math.abs((cacheHitRate(agySample, "antigravity") ?? 0) - 11846 / 14766) < 1e-9);
    assert.deepEqual(normalizedUsageTotals(agySample, "antigravity"), {
      provider_total_tokens: 2993,
      effective_input_tokens: 14766,
      uncached_input_tokens: 2920,
      comparable_total_tokens: 14839,
      total_includes_cache: false,
    });
    assert.deepEqual(normalizedUsageTotals(usage({ input_tokens: 47709, cache_read_tokens: 39424, output_tokens: 458, total_tokens: 48167 }), "hermes"), {
      provider_total_tokens: 48167,
      effective_input_tokens: 47709,
      uncached_input_tokens: 8285,
      comparable_total_tokens: 48167,
      total_includes_cache: true,
    });
    assert.deepEqual(normalizedUsageTotals(agySample, "unknown-harness"), {
      provider_total_tokens: 2993,
      effective_input_tokens: null,
      uncached_input_tokens: null,
      comparable_total_tokens: null,
      total_includes_cache: null,
    });
  });

  it("推理不重复加（B2-4）；全未知保持未知，不造数", () => {
    assert.equal(totalFromUsage(usage({ input_tokens: 10, output_tokens: 5, reasoning_tokens: 2 }), "codex").total_tokens, 15);
    const none = totalFromUsage(usage({}), "codex");
    assert.equal(none.total_tokens, null);
    assert.equal(none.total_source, "unknown");
    const acc = new UsageAccumulator("hermes");
    assert.equal(acc.merged().seen, false);
  });

  it("daily/monthly 是真周期（B3-3）", () => {
    assert.deepEqual(periodWindow("daily", "2026-12-21T15:00:00.000Z"),
      { start: "2026-12-21T00:00:00.000Z", end: "2026-12-22T00:00:00.000Z" });
    assert.deepEqual(periodWindow("monthly", "2026-12-21T15:00:00.000Z"),
      { start: "2026-12-01T00:00:00.000Z", end: "2027-01-01T00:00:00.000Z" });
  });
});

/* ───────────────────────── B3 五入口全被闸 ───────────────────────── */

describe("B3 唯一入口", () => {
  it("硬剧本：使命十万上限，团队自己不限，任务在启动前被使命池拦下", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    await api(b, "PATCH", `/api/v1/missions/${missionId}/budget`,
      { body: { period: "monthly", hard_limit_tokens: 100_000 } });
    // 规划真跑一轮：产出一个任务，规划本身花一千。
    b.adapter.enqueue(planHandler([
      { key: "t1", title: "烧钱任务", description: "实现模块", priority: "high", depends_on: [], evidence_sources: ["契约目标"] },
    ], 1000));
    await b.app.missionWorker.tick();
    const mission = b.app.store.getMission(missionId)!;
    const teamId = mission.team_id!;
    assert.ok(teamId, "使命应建出团队");
    const tasks = b.app.store.listTeamTasks(teamId);
    assert.equal(tasks.length, 1);

    // 团队预算：硬上限放开到四亿（旧默认），预留五十万——旧代码在这儿直接开跑。
    const patched = await api(b, "PATCH", `/api/v1/teams/${teamId}/budget`,
      { body: { unknown_reserve_tokens: 500_000, hard_cap_tokens: 400_000_000 } });
    assert.equal(patched.status, 200, JSON.stringify(patched.json));
    const callsBefore = b.adapter.calls.length;
    await b.app.worker.tick();

    assert.equal(b.adapter.calls.length, callsBefore, "模型不许被调用");
    assert.equal(b.app.store.getTeamTask(tasks[0]!.id)?.status, "ready");
    assert.equal(b.app.store.getTeam(teamId)?.status, "paused");
    const budgetEvents = b.app.store.listTeamEvents(teamId, 0, 1000)
      .filter((e) => e.type === "team.budget")
      .map((e) => JSON.parse(e.data_json) as Json);
    assert.ok(budgetEvents.some((e) => e.denial?.pool_kind === "mission"),
      `阻塞要说清卡在使命池：${JSON.stringify(budgetEvents)}`);

    // 抬上限、恢复团队，任务真跑；使命页包含规划加团队消耗，全局不重复。
    await api(b, "PATCH", `/api/v1/missions/${missionId}/budget`,
      { body: { period: "monthly", hard_limit_tokens: 2_000_000 } });
    await api(b, "POST", `/api/v1/teams/${teamId}/resume`, { body: {} });
    b.adapter.enqueue(textThenUsage("任务完成",
      usage({ input_tokens: 40_000, output_tokens: 10_000, total_tokens: 50_000 })));
    await b.app.worker.tick();
    for (let i = 0; i < 400 && b.app.store.getTeamTask(tasks[0]!.id)?.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const view = (await api(b, "GET", `/api/v1/missions/${missionId}/budget`)).json as Json;
    assert.equal(view.used_tokens, 51_000, "使命页 = 规划 1000 + 团队 50000");
    const summary = ledgerSummary(b.app.store);
    assert.equal(summary.total.settled_tokens, 51_000, "团队消耗同时进使命视图，但全局只数一遍");
    assert.equal(summary.by_entry.find((g) => g.key === "mission_planning")?.settled_tokens, 1000);
    assert.equal(summary.by_entry.find((g) => g.key === "team_task")?.settled_tokens, 50_000);
    assert.equal(summary.by_mission[0]?.settled_tokens, 51_000);
    assert.equal(summary.by_team[0]?.settled_tokens, 50_000);
  });

  it("普通会话被全局池拦：409、不建轮次、不调用模型", async () => {
    const b = await boot();
    const sessionId = await makeSession(b);
    const patch = await api(b, "PATCH", "/api/v1/budget/global-pool",
      { body: { hard_limit_tokens: 1000, period: "daily" } });
    assert.equal(patch.status, 200, JSON.stringify(patch.json));
    const res = await api(b, "POST", `/api/v1/sessions/${sessionId}/messages`,
      { body: { text: "跑个大任务" } });
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.error.code, "NXC-BUDGET-EXCEEDED");
    assert.equal(res.json.error.details.denial.pool_kind, "quota_pool");
    assert.equal(res.json.error.details.denial.pool_id, "global-tokens-pool");
    assert.equal(b.app.store.latestTurn(sessionId), undefined);
    assert.equal(b.adapter.calls.length, 0);

    // 第二天窗口重置，同样的调用放行并真入账。
    await api(b, "PATCH", "/api/v1/budget/global-pool",
      { body: { hard_limit_tokens: 500_000, period: "daily" } });
    b.adapter.enqueue(textThenUsage("好", usage({ input_tokens: 100, output_tokens: 50, total_tokens: 150 })));
    const ok = await api(b, "POST", `/api/v1/sessions/${sessionId}/messages`, { body: { text: "hi" } });
    assert.equal(ok.status, 202, JSON.stringify(ok.json));
    assert.ok(ok.json.budget_receipt_id);
    await waitTurn(b, sessionId);
    const receipts = listReceipts(b.app.store);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.entry, "interactive");
    assert.equal(receipts[0]?.total_tokens, 150);
  });

  it("团队剩一千时广播：投递留 pending 且有阻塞事件，不是全员开跑（B3-2）", async () => {
    const b = await boot();
    const team = await makeTeam(b);
    await api(b, "PATCH", `/api/v1/teams/${team.teamId}/budget`,
      { body: { hard_cap_tokens: 1000, unknown_reserve_tokens: 200_000 } });
    const res = await api(b, "POST", `/api/v1/teams/${team.teamId}/messages`,
      { body: { from_member_id: team.leadId, kind: "broadcast", body: "全员开跑大任务" } });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    await b.app.worker.tick();
    assert.equal(b.adapter.calls.length, 0, "消息入口同样过闸");
    const deliveries = b.app.store.listTeamDeliveries(team.teamId);
    assert.ok(deliveries.length > 0 && deliveries.every((d) => d.status === "pending"));
    const blocked = b.app.store.listTeamEvents(team.teamId, 0, 1000)
      .filter((e) => e.type === "team.budget")
      .map((e) => JSON.parse(e.data_json) as Json)
      .filter((e) => e.entry === "team_message");
    assert.ok(blocked.length > 0 && blocked[0].denial.pool_kind === "team");

    // 抬上限后投递继续，消息轮次只记一遍账（旧代码 worker 还会补记）。
    await api(b, "PATCH", `/api/v1/teams/${team.teamId}/budget`,
      { body: { hard_cap_tokens: 10_000_000, unknown_reserve_tokens: 10_000 } });
    b.adapter.enqueue(textThenUsage("收到", usage({ input_tokens: 500, output_tokens: 100, total_tokens: 600 })));
    await b.app.worker.tick();
    for (let i = 0; i < 400 && listReceipts(b.app.store).every((r) => r.status !== "settled"); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await b.app.worker.tick();
    const messageReceipts = listReceipts(b.app.store).filter((r) => r.entry === "team_message");
    assert.equal(messageReceipts.length, 1);
    assert.equal(messageReceipts[0]?.total_tokens, 600);
    assert.equal(ledgerSummary(b.app.store).total.settled_tokens, 600);
  });

  it("使命规划和后台记忆超限都被拦；记忆不挂使命也进预算，重试是新收据", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    await api(b, "PATCH", `/api/v1/missions/${missionId}/budget`,
      { body: { period: "monthly", hard_limit_tokens: 500 } });
    await b.app.missionWorker.tick();
    assert.equal(b.adapter.calls.length, 0, "规划预留一千 > 上限五百，不许调用");
    const types = b.app.store.listMissionEvents(missionId, 0, 1000).map((e) => e.type);
    assert.ok(types.includes("budget.exhausted"));

    // 后台记忆（无使命）：全局池挡住时 job 留队里，不调用模型。
    await api(b, "PATCH", "/api/v1/budget/global-pool",
      { body: { hard_limit_tokens: 1000, period: "daily" } });
    const sessionId = await makeSession(b);
    const job = b.app.memoryAutomation.enqueueExtractForTurn({
      sessionId, turnId: "turn-b23-memory", turnStatus: "succeeded",
      userText: "记住这个约定：以后都先跑测试再说完成，这是长期偏好。".repeat(4),
      assistantText: "好的，记住了，以后都会先跑测试。".repeat(4),
    });
    assert.ok(job !== null);
    const jobId = job.id;
    await b.app.memoryAutomation.tick();
    assert.equal(b.adapter.calls.length, 0);
    const blockedJob = b.app.memoryAutomation.listJobs({}).find((j) => j.id === jobId)!;
    assert.equal(blockedJob.status, "pending", "预算不够是排队不是失败");

    // 抬上限：第一次失败（重试），第二次成功——两张收据，不复用。
    await api(b, "PATCH", "/api/v1/budget/global-pool",
      { body: { hard_limit_tokens: 100_000_000, period: "daily" } });
    b.advance(2 * 60 * 60 * 1000);
    b.adapter.enqueue(async function* () { throw new Error("上游抖了一下"); });
    await b.app.memoryAutomation.tick();
    b.adapter.enqueue(textThenUsage('{"candidates":[]}',
      usage({ input_tokens: 800, output_tokens: 200, total_tokens: 1000 })));
    b.advance(2 * 60 * 60 * 1000);
    await b.app.memoryAutomation.tick();
    const memoryReceipts = listReceipts(b.app.store).filter((r) => r.entry === "background_memory");
    assert.equal(memoryReceipts.length, 2, JSON.stringify(memoryReceipts));
    assert.ok(memoryReceipts.every((r) => r.lane === "background"));
    assert.ok(memoryReceipts.some((r) => r.total_tokens === 1000));
  });

  it("盲审会话靠反查进使命池（第六条路径，普通消息入口也逃不掉）", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    await api(b, "PATCH", `/api/v1/missions/${missionId}/budget`,
      { body: { period: "monthly", hard_limit_tokens: 1000 } });
    const sessionId = await makeSession(b, "盲审");
    // 构造盲审行（形状按 fresh-eyes 的插入），然后走真实的普通消息路由。
    b.app.store.db.prepare(
      `INSERT INTO review_runs (id, mission_id, reviewer_session_id, harness_id, status, isolation_json, created_at)
       VALUES (?, ?, ?, 'scripted', 'running', '{}', ?)`,
    ).run("fe-1", missionId, sessionId, b.now());
    const res = await api(b, "POST", `/api/v1/sessions/${sessionId}/messages`,
      { body: { text: "审查这个使命" } });
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.error.details.denial.pool_kind, "mission");
  });

  it("成员会话直接发消息也进团队池（归属从库反查，不信调用方）", async () => {
    const b = await boot();
    const team = await makeTeam(b);
    await api(b, "PATCH", `/api/v1/teams/${team.teamId}/budget`,
      { body: { hard_cap_tokens: 1000, unknown_reserve_tokens: 200_000 } });
    const res = await api(b, "POST", `/api/v1/sessions/${team.jiaSession}/messages`,
      { body: { text: "绕过团队直接跑" } });
    assert.equal(res.status, 409);
    assert.equal(res.json.error.details.denial.pool_kind, "team");
  });
});

/* ───────────────────────── A4 假供给：共享池 / 保留区 / 费用 ───────────────────────── */

// 订阅账号和额度池实体归 A4，这里是接口的假供给：窗口边界、价格、
// 官方用量全是构造值，证明闸会用接口，不证明任何一家的真实额度。
function fakeSupply(): QuotaSupply {
  return {
    poolsForCall: (_identity, nowIso) => {
      const day = nowIso.slice(0, 10);
      return [{
        id: "fake-sub-1", kind: "subscription", name: "假订阅账号",
        provider_id: "fake-provider", account_label: "假账号",
        windows: [{
          kind: "daily",
          window_start: `${day}T00:00:00.000Z`,
          window_end: new Date(Date.parse(`${day}T00:00:00.000Z`) + 86400000).toISOString(),
          hard_limit_tokens: 1_000_000, soft_limit_tokens: 800_000,
          interactive_reserve_tokens: 200_000,
          external_used_tokens: 0, external_used_source: "none",
        }],
        hard_limit_cost_micros: null, cost_currency: null,
        subscription_usage: null, // 官方没报就是 null，不许从 token 反推
      }];
    },
    pricingFor: () => ({
      currency: "USD", input_micros_per_million: 3_000_000,
      cache_read_micros_per_million: 300_000, cache_write_micros_per_million: 3_750_000,
      output_micros_per_million: 15_000_000, pricing_version: "fake-pricing-v1",
    }),
  };
}

describe("B3 共享额度池（A4 假供给）", () => {
  it("两个使命共用一百万池：第二个预留被共享池原子拦下", async () => {
    const b = await boot({ quotaSupply: fakeSupply() });
    const m1 = await createMission(b);
    const m2 = await createMission(b);
    // 各自使命池都很大，卡住它们的只能是共享订阅池。
    for (const m of [m1, m2]) {
      await api(b, "PATCH", `/api/v1/missions/${m}/budget`,
        { body: { period: "monthly", hard_limit_tokens: 100_000_000 } });
    }
    const gate = b.app.budgetGate;
    const first = gate.admit(null, { entry: "mission_planning", missionId: m1, estimatedTokens: 700_000, harness: "scripted" });
    assert.equal(first.ok, true);
    const second = gate.admit(null, { entry: "mission_planning", missionId: m2, estimatedTokens: 700_000, harness: "scripted" });
    assert.equal(second.ok, false, "70万+70万 > 100万，第二个必须被拦");
    if (!second.ok) assert.equal(second.denial.pool_kind, "quota_pool");
    // 第一个释放后第二个就进得去——拦的是预留，不是使命本身。
    if (first.ok) gate.release(first.receipt.id, "test");
    assert.equal(gate.admit(null, { entry: "mission_planning", missionId: m2, estimatedTokens: 700_000, harness: "scripted" }).ok, true);
  });

  it("交互保留区只挡后台：最后二十万后台碰不了，用户能用", async () => {
    const b = await boot({ quotaSupply: fakeSupply() });
    const gate = b.app.budgetGate;
    const used = gate.admit(null, { entry: "interactive", estimatedTokens: 750_000, harness: "scripted" });
    assert.equal(used.ok, true);
    if (used.ok) gate.settle(used.receipt.id, { tokens: 750_000, source: "provider" });
    // 剩 25 万，其中 20 万是保留区：后台要 10 万不行，用户要 20 万行。
    const background = gate.admit(null, { entry: "background_memory", estimatedTokens: 100_000, harness: "scripted" });
    assert.equal(background.ok, false);
    const interactive = gate.admit(null, { entry: "interactive", estimatedTokens: 200_000, harness: "scripted" });
    assert.equal(interactive.ok, true);
  });

  it("费用只在供给方给价格时出现，token/费用/订阅额度分开存", async () => {
    const b = await boot({ quotaSupply: fakeSupply() });
    const sessionId = await makeSession(b);
    b.adapter.enqueue(textThenUsage("好", usage({
      input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 100_000, total_tokens: 1_100_000,
    })));
    // 预留 20 万放行，实际 110 万：单次调用截不断，收据如实记超预留。
    const res = await api(b, "POST", `/api/v1/sessions/${sessionId}/messages`, { body: { text: "跑" } });
    assert.equal(res.status, 202);
    await waitTurn(b, sessionId);
    const receipt = listReceipts(b.app.store)[0]!;
    assert.equal(receipt.total_tokens, 1_100_000);
    assert.ok((receipt.cost_micros ?? 0) > 0, "假供给给了价格，费用该有数");
    assert.equal(receipt.pricing_version, "fake-pricing-v1");
    const view = (await api(b, "GET", "/api/v1/budget/receipts")).json.receipts[0] as Json;
    assert.ok(view.over_reserve_tokens > 0, "超预留要如实显示，不承诺精确控制");

    // 没供给价格的默认应用：费用留空，闸不内置会过期的价格表。
    const b2 = await boot();
    const s2 = await makeSession(b2);
    b2.adapter.enqueue(textThenUsage("好", usage({ input_tokens: 100, output_tokens: 10, total_tokens: 110 })));
    await api(b2, "POST", `/api/v1/sessions/${s2}/messages`, { body: { text: "跑" } });
    await waitTurn(b2, s2);
    assert.equal(listReceipts(b2.app.store)[0]?.cost_micros, null);
  });
});

/* ───────────────────────── 核销与恢复 ───────────────────────── */

describe("B3 核销", () => {
  it("失败有计量按计量、没计量按预留 unknown、没真调用释放、重复核销不双记", async () => {
    const b = await boot();
    const s = await makeSession(b);
    // 1) 跑到一半失败，已有计量
    b.adapter.enqueue(async function* (input) {
      yield { type: "harness.session", data: { harness_session_id: "x" } };
      yield { type: "usage", data: { usage: usage({ input_tokens: 5000, output_tokens: 500, total_tokens: 5500, final: false }) } };
      throw new Error("上游断了");
    });
    await api(b, "POST", `/api/v1/sessions/${s}/messages`, { body: { text: "一" } });
    await waitTurn(b, s);
    // 2) 真调用了但一个数字没报
    b.adapter.enqueue(textThenUsage("没报用量", null));
    await api(b, "POST", `/api/v1/sessions/${s}/messages`, { body: { text: "二" } });
    await waitTurn(b, s);

    const receipts = listReceipts(b.app.store);
    assert.equal(receipts.length, 2);
    const partial = receipts.find((r) => r.total_tokens === 5500)!;
    assert.equal(partial.status, "settled");
    const unknown = receipts.find((r) => r.id !== partial.id)!;
    assert.equal(unknown.usage_source, "unknown");
    assert.equal(unknown.settled_tokens, unknown.reserved_tokens, "没计量按预留保守记");
    assert.equal(unknown.total_tokens, null, "保守记账不等于造一个计量数");
    // 重复核销同一张收据：数字不变
    b.app.budgetGate.settle(partial.id, { tokens: 999_999 });
    assert.equal(listReceipts(b.app.store).find((r) => r.id === partial.id)?.total_tokens, 5500);
  });

  it("运行中用量冲破硬上限就停轮，已花的如实入账", async () => {
    const b = await boot({ adapterId: "dsh" });
    const s = await makeSession(b);
    await api(b, "PATCH", "/api/v1/budget/global-pool",
      { body: { hard_limit_tokens: 300_000, period: "daily" } });
    let steps = 0;
    b.adapter.enqueue(async function* (input) {
      yield { type: "harness.session", data: { harness_session_id: "x" } };
      for (let i = 0; i < 10; i += 1) {
        steps += 1;
        yield { type: "usage", data: { usage: usage({ input_tokens: 90_000, output_tokens: 10_000, total_tokens: 100_000, final: false, event_id: `s:${i}` }) } };
        await new Promise((r) => setTimeout(r, 5));
      }
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: "跑完了" } };
    });
    await api(b, "POST", `/api/v1/sessions/${s}/messages`, { body: { text: "大任务" } });
    await waitTurn(b, s);
    const turn = b.app.store.latestTurn(s)!;
    assert.notEqual(turn.status, "succeeded", `超限轮次不许成功收尾：${turn.status}`);
    const receipt = listReceipts(b.app.store)[0]!;
    assert.equal(receipt.status, "settled");
    assert.ok((receipt.total_tokens ?? 0) >= 300_000, "正在跑的那次截不断，但账要真");
    assert.ok(steps < 10 || receipt.partial === 1, "停轮或至少标 partial");
  });

  it("恢复扫全量：六百张残留收据一张不漏（旧版只扫 500）", async () => {
    const b = await boot();
    const gate = b.app.budgetGate;
    for (let i = 0; i < 600; i += 1) {
      const r = gate.admit(null, { entry: "background_memory", estimatedTokens: 1, harness: "scripted", memoryJobId: `job-${i}` });
      assert.equal(r.ok, true);
    }
    const result = gate.recoverAll();
    assert.equal(result.settled + result.released, 600);
    assert.equal(listReceipts(b.app.store, { status: "reserved", limit: 1000 }).length, 0);
  });

  it("旧账标 legacy 单列，护栏仍认它", async () => {
    const b = await boot();
    const team = await makeTeam(b);
    // B2 之前的旧行：只有 budget_reservations，没有收据。
    b.app.store.db.prepare(
      `INSERT INTO budget_reservations (id, team_id, member_id, task_id, attempt_id, status, reserved_tokens, settled_tokens, created_at, updated_at)
       VALUES ('legacy-1', ?, ?, NULL, NULL, 'settled', 900000, 900000, ?, ?)`,
    ).run(team.teamId, team.jiaId, b.now(), b.now());
    await api(b, "PATCH", `/api/v1/teams/${team.teamId}/budget`,
      { body: { hard_cap_tokens: 1_000_000, unknown_reserve_tokens: 200_000 } });
    const res = await api(b, "POST", `/api/v1/sessions/${team.jiaSession}/messages`, { body: { text: "跑" } });
    assert.equal(res.status, 409, "换账本不能让上限失忆");
    const summary = ledgerSummary(b.app.store);
    assert.equal(summary.legacy.team_reservations_settled_tokens, 900_000, "汇总里旧账要单列标注");
  });
});

/* ───────────────────────── 增额申请 ───────────────────────── */

describe("B3 增额（S4-11）", () => {
  it("Agent 不能自批：会话凭据路由被拒，服务层也拒非 owner", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    await api(b, "PATCH", `/api/v1/missions/${missionId}/budget`,
      { body: { period: "monthly", hard_limit_tokens: 1_000_000 } });
    const decision = b.app.missionBudget.requestIncrease(missionId,
      { amount_tokens: 500_000, reason: "不够用" }, "agent-lead");
    const sessionId = await makeSession(b);
    // A8 后模型手边只有轮次 capability；拿它批增额照样必须被拒。
    const cred = { json: { credential: b.app.toolBridge.issueCredential(b.app.store.getSession(sessionId)!, "b3-turn").capability } };
    const res = await api(b, "POST",
      `/api/v1/missions/${missionId}/decisions/${decision.id}/respond`,
      { body: { response: "approve", option_id: "approve" }, token: cred.json.credential as string });
    assert.ok([401, 403].includes(res.status), `会话凭据批增额必须被拒，实际 ${res.status}`);
    // 服务层第二道
    assert.throws(() => (b.app as Json).decisions.respondDecision(
      missionId, decision.id, { response: "approve", option_id: "approve" },
      { kind: "session", id: sessionId, credentialId: "c1", scopes: [] },
    ));
    const view = (await api(b, "GET", `/api/v1/missions/${missionId}/budget`)).json as Json;
    assert.equal(view.hard_limit_tokens, 1_000_000, "没人批，上限不许动");
  });

  it("部分批准只加批的那部分；原始配额和额外授权分得清", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    await api(b, "PATCH", `/api/v1/missions/${missionId}/budget`,
      { body: { period: "monthly", hard_limit_tokens: 1_000_000 } });
    const decision = b.app.missionBudget.requestIncrease(missionId,
      { amount_tokens: 500_000, reason: "不够用", purpose: "跑完审查" }, "agent-lead");
    assert.ok(decision.background.includes("服务端账本"), "剩余量服务端填，不信模型");
    assert.ok(decision.background.includes("未提供"), "缺的字段照实写");
    const res = await api(b, "POST",
      `/api/v1/missions/${missionId}/decisions/${decision.id}/respond`,
      { body: { response: "approve", option_id: "approve", approved_amount_tokens: 200_000 } });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const view = (await api(b, "GET", `/api/v1/missions/${missionId}/budget`)).json as Json;
    assert.equal(view.granted_extra_tokens, 200_000);
    assert.equal(view.hard_limit_tokens, 1_200_000, "只加批的二十万");
  });

  it("跨周期批准不能给新周期加钱", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    await api(b, "PATCH", `/api/v1/missions/${missionId}/budget`,
      { body: { period: "daily", hard_limit_tokens: 1_000_000 } });
    const decision = b.app.missionBudget.requestIncrease(missionId,
      { amount_tokens: 500_000, reason: "今天不够" }, "agent-lead");
    b.advance(2 * 86400000);
    const res = await api(b, "POST",
      `/api/v1/missions/${missionId}/decisions/${decision.id}/respond`,
      { body: { response: "approve", option_id: "approve" } });
    const view = (await api(b, "GET", `/api/v1/missions/${missionId}/budget`)).json as Json;
    assert.equal(view.granted_extra_tokens, 0, `过期申请不许给新周期加钱（respond ${res.status}）`);
  });
});

describe("B2 实际模型", () => {
  it("上游换模型时收据记实际模型，不记请求模型冒充", async () => {
    const b = await boot();
    const s = await makeSession(b);
    b.adapter.enqueue(async function* (input) {
      yield { type: "harness.session", data: { harness_session_id: "x" } };
      yield { type: "adapter.warning", data: { code: "MODEL_REPLACED", message: "上游换了模型 model_actual=actual-9" } };
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: "好" } };
      yield { type: "usage", data: { usage: usage({ input_tokens: 100, output_tokens: 10, total_tokens: 110 }) } };
    });
    await api(b, "POST", `/api/v1/sessions/${s}/messages`, { body: { text: "跑" } });
    await waitTurn(b, s);
    assert.equal(listReceipts(b.app.store)[0]?.model_actual, "actual-9");
  });
});
