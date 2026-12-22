// CT4-BE-04：NM3 自动提取 + 记忆自动化设置/任务/取消 + 预算预留结算 + app 接线集成测试。
// 真实 HTTP + 临时 dataDir + mock 适配器 + 注入 MemoryModelRunner（不触发真实 harness）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ERROR_CODES,
  memoryDreamRunResponseSchema,
  memoryJobsListResponseSchema,
  memorySettingsResponseSchema,
  type MemoryAutomationSettings,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import type { TurnRow } from "../src/db.js";
import type {
  MemoryModelRequest,
  MemoryModelResult,
  MemoryModelRunner,
} from "../src/memory/model-runner.js";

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
}

interface Clock {
  value: string;
}

function makeClock(start = "2026-02-01T00:00:00.000Z"): {
  clock: Clock;
  now: () => string;
  advance: (ms: number) => void;
} {
  const clock: Clock = { value: start };
  return {
    clock,
    now: () => clock.value,
    advance: (ms: number) => {
      clock.value = new Date(Date.parse(clock.value) + ms).toISOString();
    },
  };
}

interface AutomationOptions {
  startWorker?: boolean;
  intervalMs?: number;
  runner?: MemoryModelRunner;
  settings?: Partial<MemoryAutomationSettings>;
  now?: () => string;
  leaseOwner?: string;
  leaseMs?: number;
  extractReserveTokens?: number;
  dreamReserveTokens?: number;
  defaultHarness?: string;
}

async function boot(options: {
  runner?: MemoryModelRunner;
  now?: () => string;
  leaseMs?: number;
  intervalMs?: number;
} = {}): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct4-automation-"));
  roots.push(dir);
  const now = options.now ?? (() => "2026-02-01T00:00:00.000Z");
  const nxmAutomation: AutomationOptions = {
    // A1 后没有默认执行器，测试演练要显式指定 mock。
    defaultHarness: "mock",
    startWorker: false,
    now,
    leaseMs: options.leaseMs ?? 1000,
  };
  if (options.runner !== undefined) nxmAutomation.runner = options.runner;
  if (options.intervalMs !== undefined) nxmAutomation.intervalMs = options.intervalMs;
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxm: { memory: { now } },
      nxmAutomation,
      ct4: { lead: { harness: "mock", model: "mock-fast", effort: "low", permission_mode: "plan" } },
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
  return { app, base: `http://127.0.0.1:${address.port}`, dir };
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeRunner(
  handler: (
    req: MemoryModelRequest,
    index: number,
  ) => Promise<MemoryModelResult> | MemoryModelResult,
): { runner: MemoryModelRunner; calls: MemoryModelRequest[] } {
  const calls: MemoryModelRequest[] = [];
  return {
    calls,
    runner: {
      async run(req: MemoryModelRequest): Promise<MemoryModelResult> {
        calls.push(req);
        return await handler(req, calls.length - 1);
      },
    },
  };
}

async function waitForTurn(app: AppHandle, turnId: string, timeoutMs = 5000): Promise<TurnRow> {
  const started = Date.now();
  for (;;) {
    const turn = app.store.getTurn(turnId);
    if (turn !== undefined && turn.status !== "running") return turn;
    if (Date.now() - started > timeoutMs) throw new Error(`等待轮次超时: ${turnId}`);
    await sleep(15);
  }
}

async function createSession(
  b: Booted,
  body: Record<string, unknown> = {},
): Promise<string> {
  const res = await api(b, "POST", "/api/v1/sessions", {
    body: { harness: "mock", ...body },
  });
  assert.equal(res.status, 201);
  return res.json.session.id as string;
}

async function postMessage(b: Booted, sessionId: string, text: string): Promise<string> {
  const res = await api(b, "POST", `/api/v1/sessions/${sessionId}/messages`, { body: { text } });
  assert.equal(res.status, 202);
  return res.json.turn_id as string;
}

function contract(title: string): Record<string, unknown> {
  return {
    title,
    purpose: "验证 CT4 NM3 自动提取与 AutoDream",
    objective: "自动提取入队 / 预算预留结算 / 重试 / 取消",
    deadline: null,
    review_interval: null,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "strict_supervision",
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
  };
}

async function createMission(b: Booted, title: string): Promise<string> {
  const res = await api(b, "POST", "/api/v1/missions", { body: contract(title) });
  assert.equal(res.status, 201);
  return res.json.mission.id as string;
}

async function startMission(b: Booted, missionId: string): Promise<void> {
  const res = await api(b, "POST", `/api/v1/missions/${missionId}/start`, { body: {} });
  assert.equal(res.status, 200);
}

async function patchBudget(b: Booted, missionId: string, hardLimit: number | null): Promise<void> {
  const res = await api(b, "PATCH", `/api/v1/missions/${missionId}/budget`, {
    body: { hard_limit_tokens: hardLimit },
  });
  assert.equal(res.status, 200);
}

async function missionEvents(b: Booted, missionId: string): Promise<Json[]> {
  const res = await api(b, "GET", `/api/v1/missions/${missionId}/events?after_seq=0&limit=500`);
  assert.equal(res.status, 200);
  return res.json.events as Json[];
}

async function createMissionSession(
  b: Booted,
  missionId: string,
  title = "使命工作会话",
): Promise<string> {
  const session = await b.app.runtime.createSession(
    { harness: "mock", title, model: null },
    { missionId },
  );
  return session.id;
}

/** 足够长（≥100）且含价值关键词「记住：以后都这样」的用户消息。 */
const LONG_KEYWORD_TEXT =
  "记住：以后都这样。" +
  "请始终使用中文回答，并在每次修改完成后运行测试、类型检查与构建，确认没有回归后再交付。".repeat(2) +
  "这条长期偏好适用于本项目的所有后续协作、代码评审与文档输出，请不要忘记。";

const LONG_ASSISTANT_TEXT = "好的，我已记住这条长期偏好，并会在后续所有回复与代码修改中严格遵守。";

describe("CT4-BE-04 NM3 自动提取 + 记忆自动化", () => {
  it("1. 设置 API：鉴权 401、默认值、PATCH 持久化、非法 PATCH 400", async () => {
    const b = await boot();
    try {
      const noToken = await api(b, "GET", "/api/v1/memory/automation/settings", { token: null });
      assert.equal(noToken.status, 401);
      assert.equal(noToken.json.error.code, ERROR_CODES.AUTH_UNAUTHORIZED);

      const initial = await api(b, "GET", "/api/v1/memory/automation/settings");
      assert.equal(initial.status, 200);
      const parsed = memorySettingsResponseSchema.parse(initial.json);
      assert.deepEqual(parsed.settings, {
        extract_enabled: true,
        dream_enabled: true,
        dream_min_interval_hours: 24,
        dream_min_sessions: 5,
        dream_paused_scopes: [],
        extract_harness: null,
        extract_model: null,
        dream_harness: null,
        dream_model: null,
        extract_reserve_tokens: 50000,
        dream_reserve_tokens: 200000,
        extract_min_chars: 4000,
        extract_raw_retention_hours: 0,
      });

      const patched = await api(b, "PATCH", "/api/v1/memory/automation/settings", {
        body: { extract_enabled: false },
      });
      assert.equal(patched.status, 200);
      assert.equal(memorySettingsResponseSchema.parse(patched.json).settings.extract_enabled, false);
      const reread = await api(b, "GET", "/api/v1/memory/automation/settings");
      assert.equal(reread.status, 200);
      assert.equal(memorySettingsResponseSchema.parse(reread.json).settings.extract_enabled, false);

      const empty = await api(b, "PATCH", "/api/v1/memory/automation/settings", { body: {} });
      assert.equal(empty.status, 400);
      assert.equal(empty.json.error.code, ERROR_CODES.VALIDATION_INVALID_REQUEST);
      const negative = await api(b, "PATCH", "/api/v1/memory/automation/settings", {
        body: { extract_reserve_tokens: -1 },
      });
      assert.equal(negative.status, 400);
      assert.equal(negative.json.error.code, ERROR_CODES.VALIDATION_INVALID_REQUEST);
      const badSessions = await api(b, "PATCH", "/api/v1/memory/automation/settings", {
        body: { dream_min_sessions: 0 },
      });
      assert.equal(badSessions.status, 400);
    } finally {
      await b.app.close();
    }
  });

  it("2. shouldExtract 判定：短文本 / [noextract] / 关键词 / 超长 / 开关关闭", async () => {
    const b = await boot();
    try {
      const automation = b.app.memoryAutomation;
      assert.equal(automation.shouldExtract("你好", "你好"), false);
      assert.equal(
        automation.shouldExtract(`[noextract] ${LONG_KEYWORD_TEXT}`, LONG_ASSISTANT_TEXT),
        false,
      );
      assert.equal(
        automation.shouldExtract(`本次不提取 ${LONG_KEYWORD_TEXT}`, LONG_ASSISTANT_TEXT),
        false,
      );
      assert.equal(
        automation.shouldExtract(`不要记 ${LONG_KEYWORD_TEXT}`, LONG_ASSISTANT_TEXT),
        false,
      );
      assert.equal(automation.shouldExtract(LONG_KEYWORD_TEXT, LONG_ASSISTANT_TEXT), true);
      assert.equal(automation.shouldExtract("今天天气不错。".repeat(15), "嗯"), false);
      // C13：800 字不再触发真实调用；没关键词要攒够可配门槛（默认 4000）。
      assert.equal(automation.shouldExtract("今天天气不错。".repeat(120), "嗯"), false);
      assert.equal(automation.shouldExtract("今天天气不错。".repeat(600), "嗯"), true);

      const patched = await api(b, "PATCH", "/api/v1/memory/automation/settings", {
        body: { extract_enabled: false },
      });
      assert.equal(patched.status, 200);
      assert.equal(automation.shouldExtract(LONG_KEYWORD_TEXT, LONG_ASSISTANT_TEXT), false);
    } finally {
      await b.app.close();
    }
  });

  it("3. 回合完成入队（runtime hook）：长关键词消息产生 pending extract job，重复触发幂等", async () => {
    const suite = makeRunner(() => ({
      text: '{"candidates":[]}',
      usageTokens: 10,
      usageSource: "provider",
      harnessSessionId: null,
    }));
    const b = await boot({ runner: suite.runner });
    try {
      const sessionId = await createSession(b);
      const turnId = await postMessage(b, sessionId, LONG_KEYWORD_TEXT);
      const turn = await waitForTurn(b.app, turnId);
      assert.equal(turn.status, "succeeded");

      const jobs = b.app.memoryAutomation.listJobs({ kind: "extract" });
      assert.equal(jobs.length, 1);
      const job = jobs[0]!;
      assert.equal(job.kind, "extract");
      assert.equal(job.status, "pending");
      assert.equal(job.scope_id, "scope_user_default");
      assert.equal(job.mission_id, null);
      assert.equal(job.agent_id, null);
      assert.equal(job.cycle_id, null);
      assert.equal(job.idempotency_key, `extract:turn:${turnId}`);
      assert.equal(job.attempts, 0);
      assert.equal(job.max_attempts, 2);
      assert.equal(job.budget_entry_id, null);
      assert.equal(job.result, null);
      assert.equal(job.error, null);
      assert.equal(job.started_at, null);
      assert.equal(job.ended_at, null);

      const row = b.app.memory.store.getMemoryJob(job.id);
      assert.ok(row !== undefined);
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      assert.equal(payload["session_id"], sessionId);
      assert.equal(payload["turn_id"], turnId);
      assert.equal(payload["mission_id"], null);
      assert.equal(payload["agent_id"], null);
      assert.equal(payload["scope_id"], "scope_user_default");
      assert.ok(String(payload["user_text"]).includes("记住：以后都这样"));
      assert.ok(String(payload["assistant_text"]).includes("模拟执行完成"));

      // 同一 turn 再次触发（runtime hook 重放/直接调用）不重复入队。
      await b.app.memoryAutomation.handleTurnCompleted(sessionId, turnId, "succeeded");
      const again = b.app.memoryAutomation.enqueueExtractForTurn({
        sessionId,
        turnId,
        userText: LONG_KEYWORD_TEXT,
        assistantText: LONG_ASSISTANT_TEXT,
        turnStatus: "succeeded",
      });
      assert.equal(again?.id, job.id);
      assert.equal(b.app.memoryAutomation.listJobs({ kind: "extract" }).length, 1);
      assert.equal(suite.calls.length, 0);
    } finally {
      await b.app.close();
    }
  });

  it("4. 跳过规则看字段不看标题：内部/审查/真主控跳过，起名 NexusMemory 的普通会话照常提取", async () => {
    const suite = makeRunner(() => ({
      text: '{"candidates":[]}',
      usageTokens: 1,
      usageSource: "provider",
      harnessSessionId: null,
    }));
    const b = await boot({ runner: suite.runner });
    try {
      // 短消息。
      const shortSession = await createSession(b);
      const shortTurn = await postMessage(b, shortSession, "你好");
      assert.equal((await waitForTurn(b.app, shortTurn)).status, "succeeded");

      // 审查员会话（Fresh-Eyes 零记忆审查）。
      const missionId = await createMission(b, "使命跳过规则");
      const review = await b.app.freshEyes.prepareReview(missionId, { harness_id: "mock", allow_downgrade: true, prepare_only: true });
      const reviewTurn = await postMessage(b, review.reviewer_session_id, LONG_KEYWORD_TEXT);
      assert.equal((await waitForTurn(b.app, reviewTurn)).status, "succeeded");

      // C7/S3-11：真正的内部会话靠 kind=internal 跳过。
      const internal = await b.app.runtime.createSession(
        { harness: "mock", title: "随便起什么名" },
        { kind: "internal" },
      );
      const internalTurn = await postMessage(b, internal.id, LONG_KEYWORD_TEXT);
      assert.equal((await waitForTurn(b.app, internalTurn)).status, "succeeded");

      // 用户把普通会话起名「NexusMemory 笔记」：以前会被静默关记忆，现在照常。
      const titled = await createSession(b, { title: "NexusMemory 笔记" });
      const titledTurn = await postMessage(b, titled, LONG_KEYWORD_TEXT);
      assert.equal((await waitForTurn(b.app, titledTurn)).status, "succeeded");

      // 真使命主控（agent binding 角色是 lead），不是标题像主控。
      const mission = b.app.store.getMission(missionId)!;
      const leadSessionId = (await b.app.agents.ensureLeadBinding(mission)).session.id;
      const leadJob = b.app.memoryAutomation.enqueueExtractForTurn({
        sessionId: leadSessionId,
        turnId: "turn-lead-skip",
        userText: LONG_KEYWORD_TEXT,
        assistantText: LONG_ASSISTANT_TEXT,
        turnStatus: "succeeded",
      });
      assert.equal(leadJob, null);

      // 失败轮次（mock [fail]）+ 不存在的会话。
      const failSession = await createSession(b);
      const failTurn = await postMessage(b, failSession, `${LONG_KEYWORD_TEXT} [fail]`);
      const failed = await waitForTurn(b.app, failTurn);
      assert.equal(failed.status, "failed");
      const missing = b.app.memoryAutomation.enqueueExtractForTurn({
        sessionId: "no-such-session",
        turnId: "turn-missing",
        userText: LONG_KEYWORD_TEXT,
        assistantText: LONG_ASSISTANT_TEXT,
        turnStatus: "succeeded",
      });
      assert.equal(missing, null);

      // 只有起名 NexusMemory 的普通会话产生了一个 job，其余全跳过。
      const jobs = b.app.memoryAutomation.listJobs({ kind: "extract" });
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0]!.scope_id, "scope_user_default");
      assert.equal(suite.calls.length, 0);
    } finally {
      await b.app.close();
    }
  });

  it("5. extract 成功路径：敏感跳过、experience 保留、事件、预算 settle 1234/provider、available 正确", async () => {
    const suite = makeRunner(() => ({
      text: JSON.stringify({
        candidates: [
          {
            type: "user",
            title: "沟通偏好",
            summary: "中文回答并在修改后运行测试",
            body_md: "用户要求始终中文回答，修改后运行测试与类型检查。",
            tags: ["偏好", "协作"],
            experience: {
              event: "代码修改",
              reason: "确保质量",
              outcome: "通过",
              rule: "每次修改后运行测试",
              validation_status: "observed",
              confidence: 0.8,
            },
          },
          {
            type: "reference",
            title: "密钥记录",
            summary: "不应落库的凭据",
            body_md: "token sk-abcdefgh1234",
            tags: [],
          },
        ],
      }),
      usageTokens: 1234,
      usageSource: "provider",
      harnessSessionId: "fake-harness-session",
    }));
    const b = await boot({ runner: suite.runner });
    try {
      const missionId = await createMission(b, "使命提取");
      await startMission(b, missionId);
      await patchBudget(b, missionId, 100000);
      const sessionId = await createMissionSession(b, missionId);
      const scopeId = `scope_mission_${missionId}`;
      b.app.memory.ensureScopeById(scopeId, {
        kind: "mission",
        owner: "owner",
        name: "使命：使命提取",
        access_policy: "granted",
      });

      const job = b.app.memoryAutomation.enqueueExtractForTurn({
        sessionId,
        turnId: "turn-extract-5",
        userText: LONG_KEYWORD_TEXT,
        assistantText: LONG_ASSISTANT_TEXT,
        turnStatus: "succeeded",
      });
      assert.ok(job !== null);
      assert.equal(job.kind, "extract");
      assert.equal(job.mission_id, missionId);
      assert.equal(job.scope_id, scopeId);
      assert.equal(job.status, "pending");

      await b.app.memoryAutomation.tick();

      assert.equal(suite.calls.length, 1);
      const req = suite.calls[0]!;
      assert.equal(req.kind, "extract");
      assert.equal(req.jobId, job.id);
      assert.equal(req.scopeId, scopeId);
      assert.equal(req.missionId, missionId);
      assert.equal(req.agentId, null);
      assert.equal(req.cycleId, null);
      assert.equal(req.harnessId, "mock");
      assert.equal(req.model, null);
      assert.ok(req.userPrompt.includes("NEXUSCORE_MEMORY_EXTRACT_V1"));
      assert.ok(req.userPrompt.includes(`目标 scope: ${scopeId}`));
      assert.ok(req.userPrompt.includes(LONG_KEYWORD_TEXT));
      assert.ok(req.userPrompt.includes(LONG_ASSISTANT_TEXT));
      assert.ok(req.systemPrompt.includes("NexusMemory 自动提取器"));

      const jobs = b.app.memoryAutomation.listJobs({ kind: "extract" });
      assert.equal(jobs.length, 1);
      const done = jobs[0]!;
      assert.equal(done.status, "completed");
      assert.equal(done.attempts, 1);
      assert.equal(done.error, null);
      assert.equal(done.ended_at !== null, true);
      assert.ok(done.budget_entry_id !== null);
      assert.equal(done.result?.["created"], 1);
      assert.equal(done.result?.["updated"], 0);
      assert.equal(done.result?.["skipped"], 1);
      const entryIds = done.result?.["entry_ids"] as string[];
      assert.equal(entryIds.length, 1);

      // store：合法条目存在且 experience 保留；敏感候选未落库。
      const rawEntries = b.app.memory.store.listMemoryEntries(scopeId, { status: "active" });
      assert.equal(rawEntries.length, 1);
      assert.equal(rawEntries[0]?.title, "沟通偏好");
      assert.equal(rawEntries[0]?.id, entryIds[0]);
      const experience = JSON.parse(rawEntries[0]?.experience_json ?? "null") as Record<string, unknown>;
      assert.equal(experience["rule"], "每次修改后运行测试");
      assert.equal(experience["validation_status"], "observed");
      const view = b.app.memory.search({ kind: "owner" }, scopeId, { query: "", limit: 10 });
      assert.equal(view.items.length, 1);
      assert.equal(view.items[0]?.experience?.rule, "每次修改后运行测试");
      assert.ok(rawEntries.every((row) => row.title !== "密钥记录"));

      // mission 事件含 memory.updated；预算台账 reserve + settle(1234, provider)。
      const events = await missionEvents(b, missionId);
      const memoryEvent = events.find(
        (event) => event.type === "memory.updated" && event.data.source === "auto_extract",
      );
      assert.ok(memoryEvent !== undefined);
      assert.equal(memoryEvent.data.job_id, job.id);
      assert.equal(memoryEvent.data.scope_id, scopeId);
      assert.deepEqual(memoryEvent.data.entry_ids, entryIds);
      assert.equal(memoryEvent.data.created, 1);
      assert.equal(memoryEvent.data.updated, 0);
      const settledEntries = events
        .filter((event) => event.type === "budget.settled")
        .map((event) => event.data.entry as Json);
      const settled = settledEntries.find((entry) => entry.settled_amount === 1234);
      assert.ok(settled !== undefined);
      assert.equal(settled.source, "provider");
      assert.equal(settled.id, done.budget_entry_id);

      const budget = b.app.missionBudget.getView(missionId);
      assert.equal(budget.used_tokens, 1234);
      assert.equal(budget.reserved_tokens, 0);
      assert.equal(budget.available_tokens, 100000 - 1234);
    } finally {
      await b.app.close();
    }
  });

  it("6. 未知用量保守结算：usageTokens null → 按预留额 50000 结算且 source unknown", async () => {
    const suite = makeRunner(() => ({
      text: '{"candidates":[]}',
      usageTokens: null,
      usageSource: "unknown",
      harnessSessionId: null,
    }));
    const b = await boot({ runner: suite.runner });
    try {
      const missionId = await createMission(b, "使命未知用量");
      await startMission(b, missionId);
      await patchBudget(b, missionId, 100000);
      const sessionId = await createMissionSession(b, missionId);
      const scopeId = `scope_mission_${missionId}`;
      b.app.memory.ensureScopeById(scopeId, {
        kind: "mission",
        owner: "owner",
        name: "使命：使命未知用量",
        access_policy: "granted",
      });
      const job = b.app.memoryAutomation.enqueueExtractForTurn({
        sessionId,
        turnId: "turn-extract-6",
        userText: LONG_KEYWORD_TEXT,
        assistantText: LONG_ASSISTANT_TEXT,
        turnStatus: "succeeded",
      });
      assert.ok(job !== null);
      await b.app.memoryAutomation.tick();

      assert.equal(suite.calls.length, 1);
      const done = b.app.memoryAutomation.listJobs({ kind: "extract" })[0]!;
      assert.equal(done.status, "completed");
      assert.equal(done.result?.["created"], 0);
      assert.deepEqual(done.result?.["entry_ids"], []);
      assert.ok(done.budget_entry_id !== null);

      const events = await missionEvents(b, missionId);
      const settledEntries = events
        .filter((event) => event.type === "budget.settled")
        .map((event) => event.data.entry as Json);
      assert.equal(settledEntries.length, 1);
      assert.equal(settledEntries[0].settled_amount, 50000);
      assert.equal(settledEntries[0].source, "unknown");
      assert.equal(settledEntries[0].id, done.budget_entry_id);

      const budget = b.app.missionBudget.getView(missionId);
      assert.equal(budget.used_tokens, 50000);
      assert.equal(budget.reserved_tokens, 0);
      assert.equal(budget.available_tokens, 50000);
    } finally {
      await b.app.close();
    }
  });

  it("7. 重试与失败：首次抛错回 pending 且保守结算不泄漏；第二次成功；恒失败两次后 failed；dream 失败同步 failed", async () => {
    let mode: "retry" | "alwaysFail" = "retry";
    const calls: MemoryModelRequest[] = [];
    const runner: MemoryModelRunner = {
      async run(req: MemoryModelRequest): Promise<MemoryModelResult> {
        calls.push(req);
        if (mode === "alwaysFail") throw new Error("持续失败 always");
        if (calls.length === 1) throw new Error("模拟模型错误 boom-1");
        return { text: '{"candidates":[]}', usageTokens: 777, usageSource: "provider", harnessSessionId: null };
      },
    };
    const b = await boot({ runner });
    try {
      const missionId = await createMission(b, "使命重试");
      await startMission(b, missionId);
      await patchBudget(b, missionId, 200000);
      const sessionId = await createMissionSession(b, missionId);
      const scopeId = `scope_mission_${missionId}`;
      b.app.memory.ensureScopeById(scopeId, {
        kind: "mission",
        owner: "owner",
        name: "使命：使命重试",
        access_policy: "granted",
      });
      const job = b.app.memoryAutomation.enqueueExtractForTurn({
        sessionId,
        turnId: "turn-extract-7a",
        userText: LONG_KEYWORD_TEXT,
        assistantText: LONG_ASSISTANT_TEXT,
        turnStatus: "succeeded",
      });
      assert.ok(job !== null);

      // 第 1 次 tick：runner 抛错 → attempts 1、job 回 pending、error 非空、租约清空；预算保守结算（不泄漏 reserved）。
      await b.app.memoryAutomation.tick();
      assert.equal(calls.length, 1);
      let rows = b.app.memoryAutomation.listJobs({ kind: "extract" });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.status, "pending");
      assert.equal(rows[0]?.attempts, 1);
      assert.ok(String(rows[0]?.error).includes("boom-1"));
      assert.equal(rows[0]?.ended_at, null);
      const rawPending = b.app.memory.store.getMemoryJob(job.id);
      assert.equal(rawPending?.lease_owner, null);
      assert.equal(rawPending?.lease_expires_at, null);
      let budget = b.app.missionBudget.getView(missionId);
      assert.equal(budget.reserved_tokens, 0);
      assert.equal(budget.used_tokens, 50000);
      assert.equal(budget.available_tokens, 150000);

      // 第 2 次 tick：成功 completed（attempts 2）、usage 777 结算。
      await b.app.memoryAutomation.tick();
      assert.equal(calls.length, 2);
      rows = b.app.memoryAutomation.listJobs({ kind: "extract" });
      assert.equal(rows[0]?.status, "completed");
      assert.equal(rows[0]?.attempts, 2);
      assert.equal(rows[0]?.error, null);
      assert.equal(rows[0]?.result?.["created"], 0);
      budget = b.app.missionBudget.getView(missionId);
      assert.equal(budget.reserved_tokens, 0);
      assert.equal(budget.used_tokens, 50000 + 777);
      assert.equal(budget.available_tokens, 200000 - 50777);

      // 恒失败 job：两次 tick 后 failed、attempts 2、无预留泄漏。
      mode = "alwaysFail";
      const failJob = b.app.memoryAutomation.enqueueExtractForTurn({
        sessionId,
        turnId: "turn-extract-7b",
        userText: LONG_KEYWORD_TEXT,
        assistantText: LONG_ASSISTANT_TEXT,
        turnStatus: "succeeded",
      });
      assert.ok(failJob !== null);
      await b.app.memoryAutomation.tick();
      const afterOne = b.app.memoryAutomation.listJobs({ kind: "extract" }).find((item) => item.id === failJob.id);
      assert.equal(afterOne?.status, "pending");
      assert.equal(afterOne?.attempts, 1);
      assert.ok(String(afterOne?.error).includes("always"));
      await b.app.memoryAutomation.tick();
      const afterTwo = b.app.memoryAutomation.listJobs({ kind: "extract" }).find((item) => item.id === failJob.id);
      assert.equal(afterTwo?.status, "failed");
      assert.equal(afterTwo?.attempts, 2);
      assert.ok(String(afterTwo?.error).includes("always"));
      assert.ok(afterTwo?.ended_at !== null);
      const rawFailed = b.app.memory.store.getMemoryJob(failJob.id);
      assert.equal(rawFailed?.lease_owner, null);
      assert.equal(rawFailed?.lease_expires_at, null);
      budget = b.app.missionBudget.getView(missionId);
      assert.equal(budget.reserved_tokens, 0);
      assert.equal(budget.used_tokens, 50777 + 50000 * 2);
      assert.equal(budget.available_tokens, 200000 - 150777);
      assert.equal(
        b.app.store.listMissionUsageLedger(missionId, { status: "reserved" }).length,
        0,
      );

      // dream 失败：runner 恒 throw → 两次 tick 后 run failed、job failed（无预算泄漏）。
      const dream = b.app.memoryAutomation.requestDream("scope_user_default", { reason: "失败测试" });
      const callsBeforeDream = calls.length;
      await b.app.memoryAutomation.tick();
      let dreamView = memoryDreamRunResponseSchema.parse({
        dream_run: b.app.memoryAutomation.getDream(dream.id),
      }).dream_run;
      assert.equal(dreamView.status, "failed");
      assert.equal(dreamView.report, null);
      const dreamRawAfterOne = b.app.memory.store.getMemoryJob(dream.job_id);
      assert.equal(dreamRawAfterOne?.status, "pending");
      assert.equal(dreamRawAfterOne?.attempts, 1);
      await b.app.memoryAutomation.tick();
      dreamView = memoryDreamRunResponseSchema.parse({
        dream_run: b.app.memoryAutomation.getDream(dream.id),
      }).dream_run;
      assert.equal(dreamView.status, "failed");
      const dreamRawAfterTwo = b.app.memory.store.getMemoryJob(dream.job_id);
      assert.equal(dreamRawAfterTwo?.status, "failed");
      assert.equal(dreamRawAfterTwo?.attempts, 2);
      assert.ok(dreamRawAfterTwo?.ended_at !== null);
      assert.equal(calls.length, callsBeforeDream + 2);
      // 已终态不再被领取。
      await b.app.memoryAutomation.tick();
      assert.equal(calls.length, callsBeforeDream + 2);
    } finally {
      await b.app.close();
    }
  });

  it("8. 预算不足不调用（T13）：hard_limit 100 → job 留 pending 等窗口重置（B3）、mission budget_blocked、budget.exhausted", async () => {
    const suite = makeRunner(() => ({
      text: '{"candidates":[]}',
      usageTokens: 10,
      usageSource: "provider",
      harnessSessionId: null,
    }));
    const b = await boot({ runner: suite.runner });
    try {
      const missionId = await createMission(b, "使命预算不足");
      await startMission(b, missionId);
      await patchBudget(b, missionId, 100);
      const sessionId = await createMissionSession(b, missionId);
      const scopeId = `scope_mission_${missionId}`;
      b.app.memory.ensureScopeById(scopeId, {
        kind: "mission",
        owner: "owner",
        name: "使命：使命预算不足",
        access_policy: "granted",
      });
      const job = b.app.memoryAutomation.enqueueExtractForTurn({
        sessionId,
        turnId: "turn-extract-8",
        userText: LONG_KEYWORD_TEXT,
        assistantText: LONG_ASSISTANT_TEXT,
        turnStatus: "succeeded",
      });
      assert.ok(job !== null);
      await b.app.memoryAutomation.tick();

      assert.equal(suite.calls.length, 0);
      const done = b.app.memoryAutomation.listJobs({ kind: "extract" })[0]!;
      // B3：预算不够是排队不是失败，窗口重置后同一 job 继续。
      assert.equal(done.status, "pending");
      assert.ok(String(done.error).includes("budget_exceeded"));
      assert.equal(done.budget_entry_id, null);
      assert.equal(done.attempts, 0);
      assert.equal(done.ended_at, null);
      assert.equal(b.app.store.getMission(missionId)?.status, "budget_blocked");
      const events = await missionEvents(b, missionId);
      assert.ok(
        events.some(
          (event) => event.type === "budget.exhausted" && event.data.reason === "hard_limit",
        ),
      );
      const budget = b.app.missionBudget.getView(missionId);
      assert.equal(budget.reserved_tokens, 0);
      assert.equal(budget.used_tokens, 0);
    } finally {
      await b.app.close();
    }
  });

  it("9. 暂停/归档使命跳过：job skipped、runner 0 调用、无预算预留", async () => {
    const suite = makeRunner(() => ({
      text: '{"candidates":[]}',
      usageTokens: 10,
      usageSource: "provider",
      harnessSessionId: null,
    }));
    const b = await boot({ runner: suite.runner });
    try {
      // 暂停使命。
      const pausedId = await createMission(b, "使命暂停跳过");
      await startMission(b, pausedId);
      const paused = await api(b, "POST", `/api/v1/missions/${pausedId}/pause`, { body: {} });
      assert.equal(paused.status, 200);
      assert.equal(b.app.store.getMission(pausedId)?.status, "paused");
      const pausedSession = await createMissionSession(b, pausedId);
      b.app.memory.ensureScopeById(`scope_mission_${pausedId}`, {
        kind: "mission",
        owner: "owner",
        name: "使命：使命暂停跳过",
        access_policy: "granted",
      });
      const pausedJob = b.app.memoryAutomation.enqueueExtractForTurn({
        sessionId: pausedSession,
        turnId: "turn-extract-9a",
        userText: LONG_KEYWORD_TEXT,
        assistantText: LONG_ASSISTANT_TEXT,
        turnStatus: "succeeded",
      });
      assert.ok(pausedJob !== null);
      await b.app.memoryAutomation.tick();
      const pausedDone = b.app.memoryAutomation
        .listJobs({ kind: "extract" })
        .find((item) => item.id === pausedJob.id);
      assert.equal(pausedDone?.status, "skipped");
      assert.equal(pausedDone?.error, "mission_paused");
      assert.equal(pausedDone?.budget_entry_id, null);
      assert.ok(pausedDone?.ended_at !== null);
      assert.equal(b.app.store.listMissionUsageLedger(pausedId).length, 0);
      assert.equal(b.app.missionBudget.getView(pausedId).reserved_tokens, 0);

      // 归档使命。
      const archivedId = await createMission(b, "使命归档跳过");
      await startMission(b, archivedId);
      const stopped = await api(b, "POST", `/api/v1/missions/${archivedId}/stop`, { body: {} });
      assert.equal(stopped.status, 200);
      assert.equal(b.app.store.getMission(archivedId)?.status, "archived");
      const archivedSession = await createMissionSession(b, archivedId);
      b.app.memory.ensureScopeById(`scope_mission_${archivedId}`, {
        kind: "mission",
        owner: "owner",
        name: "使命：使命归档跳过",
        access_policy: "granted",
      });
      const archivedJob = b.app.memoryAutomation.enqueueExtractForTurn({
        sessionId: archivedSession,
        turnId: "turn-extract-9b",
        userText: LONG_KEYWORD_TEXT,
        assistantText: LONG_ASSISTANT_TEXT,
        turnStatus: "succeeded",
      });
      assert.ok(archivedJob !== null);
      await b.app.memoryAutomation.tick();
      const archivedDone = b.app.memoryAutomation
        .listJobs({ kind: "extract" })
        .find((item) => item.id === archivedJob.id);
      assert.equal(archivedDone?.status, "skipped");
      assert.equal(archivedDone?.error, "mission_archived");
      assert.equal(archivedDone?.budget_entry_id, null);
      assert.equal(b.app.store.listMissionUsageLedger(archivedId).length, 0);

      assert.equal(suite.calls.length, 0);
    } finally {
      await b.app.close();
    }
  });

  it("10. 取消/列表/鉴权：pending dream 取消生效且 tick 不调用 runner、二次取消 409、jobs 过滤、404/401/400", async () => {
    const suite = makeRunner(() => ({
      text: '{"candidates":[]}',
      usageTokens: 5,
      usageSource: "provider",
      harnessSessionId: null,
    }));
    const b = await boot({ runner: suite.runner });
    try {
      // 手跑 dream（user scope）→ pending → 取消。
      const created = await api(b, "POST", "/api/v1/memory/scopes/scope_user_default/dreams", {
        body: { reason: "取消测试" },
      });
      assert.equal(created.status, 202);
      const run = memoryDreamRunResponseSchema.parse(created.json).dream_run;
      assert.equal(run.status, "pending");
      assert.equal(run.report, null);

      const cancelled = await api(b, "POST", `/api/v1/memory/dreams/${run.id}/cancel`);
      assert.equal(cancelled.status, 200);
      const cancelledRun = memoryDreamRunResponseSchema.parse(cancelled.json).dream_run;
      assert.equal(cancelledRun.status, "cancelled");
      assert.ok(cancelledRun.ended_at !== null);
      const rawJob = b.app.memory.store.getMemoryJob(run.job_id);
      assert.equal(rawJob?.status, "cancelled");
      assert.ok(rawJob?.ended_at !== null);

      // tick 不调用 runner（无其他 pending job）。
      await b.app.memoryAutomation.tick();
      assert.equal(suite.calls.length, 0);

      const again = await api(b, "POST", `/api/v1/memory/dreams/${run.id}/cancel`);
      assert.equal(again.status, 409);
      assert.equal(again.json.error.code, ERROR_CODES.MEMORY_CONFLICT);
      const missingCancel = await api(b, "POST", "/api/v1/memory/dreams/no-such-dream/cancel");
      assert.equal(missingCancel.status, 404);
      assert.equal(missingCancel.json.error.code, ERROR_CODES.MEMORY_NOT_FOUND);

      // jobs 过滤。
      const filterSession = await createSession(b, { title: "任务过滤会话" });
      const extractJob = b.app.memoryAutomation.enqueueExtractForTurn({
        sessionId: filterSession,
        turnId: "turn-extract-10",
        userText: LONG_KEYWORD_TEXT,
        assistantText: LONG_ASSISTANT_TEXT,
        turnStatus: "succeeded",
      });
      assert.ok(extractJob !== null);
      const dreamPending = await api(b, "POST", "/api/v1/memory/scopes/scope_user_default/dreams", {
        body: {},
      });
      assert.equal(dreamPending.status, 202);

      const extractOnly = await api(b, "GET", "/api/v1/memory/automation/jobs?kind=extract");
      assert.equal(extractOnly.status, 200);
      const extractJobs = memoryJobsListResponseSchema.parse(extractOnly.json).jobs;
      assert.equal(extractJobs.length, 1);
      assert.equal(extractJobs[0]?.id, extractJob.id);
      assert.equal(extractJobs[0]?.status, "pending");

      const cancelledExtract = await api(
        b,
        "GET",
        "/api/v1/memory/automation/jobs?kind=extract&status=cancelled",
      );
      assert.equal(cancelledExtract.status, 200);
      assert.equal(memoryJobsListResponseSchema.parse(cancelledExtract.json).jobs.length, 0);

      const dreamJobs = await api(b, "GET", "/api/v1/memory/automation/jobs?kind=dream");
      assert.equal(dreamJobs.status, 200);
      const dreamList = memoryJobsListResponseSchema.parse(dreamJobs.json).jobs;
      assert.equal(dreamList.length, 2);
      assert.ok(dreamList.some((job) => job.id === run.job_id && job.status === "cancelled"));
      assert.ok(dreamList.some((job) => job.status === "pending"));

      const scoped = await api(
        b,
        "GET",
        "/api/v1/memory/automation/jobs?scope_id=scope_user_default",
      );
      assert.equal(scoped.status, 200);
      assert.equal(memoryJobsListResponseSchema.parse(scoped.json).jobs.length, 3);

      // 非法 query → 400；未知 scope / dream → 404；无 token → 401。
      const badKind = await api(b, "GET", "/api/v1/memory/automation/jobs?kind=bogus");
      assert.equal(badKind.status, 400);
      assert.equal(badKind.json.error.code, ERROR_CODES.VALIDATION_INVALID_REQUEST);
      const badLimit = await api(b, "GET", "/api/v1/memory/automation/jobs?limit=0");
      assert.equal(badLimit.status, 400);

      const unknownScopeDream = await api(b, "POST", "/api/v1/memory/scopes/scope_missing_xyz/dreams", {
        body: {},
      });
      assert.equal(unknownScopeDream.status, 404);
      assert.equal(unknownScopeDream.json.error.code, ERROR_CODES.MEMORY_SCOPE_NOT_FOUND);
      const unknownScopeList = await api(b, "GET", "/api/v1/memory/scopes/scope_missing_xyz/dreams");
      assert.equal(unknownScopeList.status, 404);
      assert.equal(unknownScopeList.json.error.code, ERROR_CODES.MEMORY_SCOPE_NOT_FOUND);
      const unknownDream = await api(b, "GET", "/api/v1/memory/dreams/no-such-dream");
      assert.equal(unknownDream.status, 404);
      assert.equal(unknownDream.json.error.code, ERROR_CODES.MEMORY_NOT_FOUND);

      for (const path of [
        "/api/v1/memory/automation/jobs",
        "/api/v1/memory/scopes/scope_user_default/dreams",
        "/api/v1/memory/dreams/no-such-dream",
      ]) {
        const noToken = await api(b, "GET", path, { token: null });
        assert.equal(noToken.status, 401);
      }
    } finally {
      await b.app.close();
    }
  });

  it("11. RuntimeMemoryModelRunner + 显式 mock 标记集成：自动提取与 AutoDream 走 mock 解析空结果完成", async () => {
    const b = await boot();
    try {
      const sessionId = await createSession(b);
      const turnId = await postMessage(b, sessionId, LONG_KEYWORD_TEXT);
      assert.equal((await waitForTurn(b.app, turnId)).status, "succeeded");
      const pending = b.app.memoryAutomation.listJobs({ kind: "extract" });
      assert.equal(pending.length, 1);
      assert.equal(pending[0]?.status, "pending");

      // 默认 runner 新建 "NexusMemory 自动提取 <jobId>" 会话 → mock 返回 {"candidates":[]}。
      await b.app.memoryAutomation.tick();
      const jobs = b.app.memoryAutomation.listJobs({ kind: "extract" });
      assert.equal(jobs.length, 1);
      const done = jobs[0]!;
      assert.equal(done.status, "completed");
      assert.equal(done.error, null);
      assert.deepEqual(done.result, { created: 0, updated: 0, skipped: 0, tombstoned: 0, entry_ids: [] });
      const sessions = b.app.store.listAllSessions();
      const autoSession = sessions.find(
        (row) => row.title === `NexusMemory 自动提取 ${done.id}`,
      );
      assert.ok(autoSession !== undefined);
      assert.equal(autoSession?.harness, "mock");
      assert.equal(autoSession?.mission_id, null);

      // mock 标记返回无 usage 事件 → usage 未知但 dream 仍成功（tokens/usage_source 为 null）。
      const created = await api(b, "POST", "/api/v1/memory/scopes/scope_user_default/dreams", {
        body: {},
      });
      assert.equal(created.status, 202);
      const dreamRun = memoryDreamRunResponseSchema.parse(created.json).dream_run;
      await b.app.memoryAutomation.tick();
      const got = await api(b, "GET", `/api/v1/memory/dreams/${dreamRun.id}`);
      assert.equal(got.status, 200);
      const finished = memoryDreamRunResponseSchema.parse(got.json).dream_run;
      assert.equal(finished.status, "completed");
      assert.equal(finished.report?.summary, "模拟整理完成");
      assert.deepEqual(finished.report?.created_entry_ids, []);
      assert.deepEqual(finished.report?.archived_entry_ids, []);
      assert.deepEqual(finished.report?.conflicts, []);
      assert.deepEqual(finished.report?.skipped, []);
      assert.equal(finished.report?.tokens, null);
      assert.equal(finished.report?.usage_source, null);
      assert.equal(finished.report?.rollback, null);
      const dreamSession = b.app.store
        .listAllSessions()
        .find((row) => row.title === `NexusMemory AutoDream 整理 ${dreamRun.job_id}`);
      assert.ok(dreamSession !== undefined);
    } finally {
      await b.app.close();
    }
  });
});
