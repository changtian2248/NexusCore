// CT2-BE-04：CT2 验收测试（T04 / T05 / T06 / T07 / T08 / T17）。
// 真实 HTTP + 临时 dataDir + 注入时钟；team worker 与 mission worker 定时器都关闭，手动 tick()。
// 规格：docs/CT2_SPEC.md §5.1 第三项、§2–§4。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { missionBudgetViewSchema } from "@nexuscore/contracts";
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
  nowIso(): string;
  advance(ms: number): void;
}

/** 临时 dataDir + 可控时钟（默认 2026-12-19T00:00:00.000Z）。 */
async function boot(): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct2-authz-"));
  roots.push(dir);
  let clockMs = Date.parse("2026-12-19T00:00:00.000Z");
  const now = (): string => new Date(clockMs).toISOString();
  const advance = (ms: number): void => {
    clockMs += ms;
  };
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false, service: { now }, worker: { now, leaseMs: 60000 } },
      ct2: { decisions: { now }, budget: { now } },
      ct4: { cycleExecutor: "stub" },
    },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return { app, base: `http://127.0.0.1:${address.port}`, nowIso: now, advance };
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

/** 合法契约：默认 interval 60s 唤醒 + 协作授权 / 忠实执行 / 精益。 */
function missionBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "使命 CT2 验收",
    purpose: "验证 CT2 授权与预算验收项",
    objective: "跑通 T04/T05/T06/T07/T08/T17",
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

/** 建使命并 start（draft → ready）。 */
async function createStarted(b: Booted, overrides: Record<string, unknown> = {}): Promise<string> {
  const created = await api(b, "POST", "/api/v1/missions", missionBody(overrides));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.mission.id as string;
  const started = await api(b, "POST", `/api/v1/missions/${id}/start`, {});
  assert.equal(started.status, 200);
  return id;
}

async function detail(b: Booted, id: string): Promise<Json> {
  const res = await api(b, "GET", `/api/v1/missions/${id}`);
  assert.equal(res.status, 200);
  return res.json;
}

async function budget(b: Booted, id: string): Promise<Json> {
  const res = await api(b, "GET", `/api/v1/missions/${id}/budget`);
  assert.equal(res.status, 200);
  missionBudgetViewSchema.parse(res.json);
  return res.json;
}

async function patchBudget(b: Booted, id: string, body: unknown): Promise<Json> {
  const res = await api(b, "PATCH", `/api/v1/missions/${id}/budget`, body);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json;
}

async function events(b: Booted, id: string): Promise<Json[]> {
  const res = await api(b, "GET", `/api/v1/missions/${id}/events?after_seq=0&limit=500`);
  assert.equal(res.status, 200);
  return res.json.events as Json[];
}

async function eventTypes(b: Booted, id: string): Promise<string[]> {
  return (await events(b, id)).map((event) => event.type as string);
}

function cycles(b: Booted, id: string): Json[] {
  return b.app.store.listMissionCycles(id) as unknown as Json[];
}

function pendingTriggers(b: Booted, id: string): Json[] {
  return b.app.store.listTriggerEvents(id, { status: "pending" }) as unknown as Json[];
}

function activeWake(b: Booted, id: string): Json[] {
  return (b.app.store.listSchedules(id) as unknown as Json[]).filter(
    (row) => row.kind === "wake" && row.status === "active",
  );
}

function codeOf(json: Json): string {
  return json?.error?.code ?? "";
}

async function evaluate(b: Booted, id: string, body: Record<string, unknown>): Promise<Json> {
  const res = await api(b, "POST", `/api/v1/missions/${id}/policy/evaluate`, {
    mission_id: id,
    ...body,
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.verdict as Json;
}

describe("CT2 验收（T04 / T05 / T06 / T07 / T08 / T17）", () => {
  it("T04 精益模式周额度不足：停止超预算派发、记录原因、提交申请/获批后恢复", async () => {
    const b = await boot();
    try {
      const id = await createStarted(b);
      await b.app.missionWorker.tick();

      // 周期 1 完成、sleeping、schedule next = t + 60s。
      const first = await detail(b, id);
      assert.equal(first.mission.status, "sleeping");
      assert.equal(first.latest_cycle.status, "completed");
      assert.equal(first.latest_cycle.cycle_no, 1);
      assert.equal(cycles(b, id).length, 1);
      const wakes = activeWake(b, id);
      assert.equal(wakes.length, 1);
      assert.equal(wakes[0]!.next_wake_at, new Date(Date.parse(b.nowIso()) + 60_000).toISOString());

      // 设硬上限 1000 → 预留 900 成功 → 再预留 200 超限。
      const patched = await patchBudget(b, id, { hard_limit_tokens: 1000 });
      assert.equal(patched.hard_limit_tokens, 1000);

      const ok = b.app.missionBudget.reserve(id, { tokens: 900, source: "provider" });
      assert.equal(ok.ok, true);

      const over = b.app.missionBudget.reserve(id, { tokens: 200 });
      assert.equal(over.ok, false);
      if (over.ok) throw new Error("应超预算");
      assert.equal(over.code, "budget_exceeded");

      const blocked = await detail(b, id);
      assert.equal(blocked.mission.status, "budget_blocked");
      const exhausted = (await events(b, id)).filter((event) => event.type === "budget.exhausted");
      assert.equal(exhausted.length, 1);
      assert.equal(exhausted[0]!.data.reason, "hard_limit");

      // budget_blocked 期间到期 schedule 不触发、不新增周期。
      b.advance(60_000);
      await b.app.missionWorker.tick();
      assert.equal(cycles(b, id).length, 1);
      assert.equal(pendingTriggers(b, id).length, 0);

      // 提交增额申请 → 批准。
      const requested = await api(b, "POST", `/api/v1/missions/${id}/budget/increase`, {
        amount_tokens: 500,
        reason: "补充预算继续工作",
      });
      assert.equal(requested.status, 201);
      const decision = requested.json.decision as Json;
      assert.equal(decision.kind, "budget_increase");
      assert.equal(decision.status, "pending");

      const responded = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${decision.id}/respond`,
        { response: "approve", base_version: 1 },
      );
      assert.equal(responded.status, 200, JSON.stringify(responded.json));
      assert.equal(responded.json.decision.status, "approved");

      const view = await budget(b, id);
      assert.equal(view.hard_limit_tokens, 1500);
      assert.equal(view.granted_extra_tokens, 500);
      assert.equal(view.reserved_tokens, 900);

      const resumed = await detail(b, id);
      assert.equal(resumed.mission.status, "ready");

      const types = await eventTypes(b, id);
      for (const type of ["budget.increase_requested", "budget.increase_granted", "mission.resumed"]) {
        assert.equal(types.includes(type), true, `缺事件 ${type}`);
      }
      const resumedEvents = (await events(b, id)).filter(
        (event) => event.type === "mission.resumed" && event.data.reason === "budget_granted",
      );
      assert.equal(resumedEvents.length, 1);

      // 恢复后到期 schedule 补偿：恰好新增 1 个周期。
      await b.app.missionWorker.tick();
      const all = cycles(b, id);
      assert.equal(all.length, 2);
      assert.equal(all[all.length - 1]!.status, "completed");
      const after = await detail(b, id);
      assert.equal(after.mission.status, "sleeping");
    } finally {
      await b.app.close();
    }
  });

  it("T05 批准只对批准的使命/额度/周期生效；过期批准不可重放", async () => {
    const b = await boot();
    try {
      const a = await createStarted(b, { title: "使命 A" });
      const bId = await createStarted(b, { title: "使命 B" });
      await patchBudget(b, a, { hard_limit_tokens: 1000 });
      await patchBudget(b, bId, { hard_limit_tokens: 1000 });

      const requested = await api(b, "POST", `/api/v1/missions/${a}/budget/increase`, {
        amount_tokens: 500,
        reason: "A 增额",
      });
      assert.equal(requested.status, 201);
      const decisionId = requested.json.decision.id as string;
      const approved = await api(
        b,
        "POST",
        `/api/v1/missions/${a}/decisions/${decisionId}/respond`,
        { response: "approve" },
      );
      assert.equal(approved.status, 200);
      assert.equal(approved.json.decision.status, "approved");

      const viewA = await budget(b, a);
      assert.equal(viewA.hard_limit_tokens, 1500);
      assert.equal(viewA.granted_extra_tokens, 500);

      // B 不受影响。
      const viewB = await budget(b, bId);
      assert.equal(viewB.hard_limit_tokens, 1000);
      assert.equal(viewB.granted_extra_tokens, 0);

      // 过期批准不可重放。
      const expiring = await api(b, "POST", `/api/v1/missions/${a}/decisions`, {
        kind: "budget_increase",
        title: "过期增额",
        cost_impact_tokens: 700,
        expires_at: new Date(Date.parse(b.nowIso()) + 1000).toISOString(),
      });
      assert.equal(expiring.status, 201);
      const expiringId = expiring.json.decision.id as string;

      b.advance(2000);
      const expiredRes = await api(
        b,
        "POST",
        `/api/v1/missions/${a}/decisions/${expiringId}/respond`,
        { response: "approve" },
      );
      assert.equal(expiredRes.status, 409);
      assert.equal(codeOf(expiredRes.json), "NXC-DECISION-EXPIRED");

      const listed = await api(b, "GET", `/api/v1/missions/${a}/decisions`);
      assert.equal(listed.status, 200);
      const expiredDecision = (listed.json.decisions as Json[]).find((row) => row.id === expiringId);
      assert.ok(expiredDecision !== undefined);
      assert.equal(expiredDecision.status, "expired");

      const afterExpiry = await budget(b, a);
      assert.equal(afterExpiry.granted_extra_tokens, 500);
      assert.equal(afterExpiry.hard_limit_tokens, 1500);

      // 已批准决策再次回复 → 409，且 grant 只有 1 条。
      const replay = await api(b, "POST", `/api/v1/missions/${a}/decisions/${decisionId}/respond`, {
        response: "approve",
      });
      assert.equal(replay.status, 409);
      assert.equal(codeOf(replay.json), "NXC-DECISION-INVALID_STATE");

      const grants = (b.app.store.listMissionUsageLedger(a) as unknown as Json[]).filter(
        (row) => row.kind === "grant",
      );
      assert.equal(grants.length, 1);
      assert.equal(grants[0]!.settled_amount, 500);
    } finally {
      await b.app.close();
    }
  });

  it("T06 高自主预设下越权仍被控制平面拒绝", async () => {
    const b = await boot();
    try {
      const id = await createStarted(b, { decision_authority: "free_evolution" });

      const readOnly = await evaluate(b, id, { action: "read_only" });
      assert.equal(readOnly.decision, "allow");

      const publish = await evaluate(b, id, { action: "publish" });
      assert.equal(publish.decision, "requires_approval");
      assert.equal(publish.requires_approval_kind, "release");

      const sourceChange = await evaluate(b, id, { action: "system_source_change" });
      assert.equal(sourceChange.decision, "requires_approval");
      assert.equal(sourceChange.requires_approval_kind, "approval");

      const denies: { action: string; context: Record<string, unknown>; rule: string }[] = [
        {
          action: "system_source_change",
          context: { self_approved: true },
          rule: "system_source_self_approve",
        },
        { action: "contract_change", context: { self_approved: true }, rule: "self_escalation" },
        {
          action: "budget_increase_request",
          context: { self_approved: true },
          rule: "self_escalation",
        },
        {
          action: "read_only",
          context: { modify_control_plane: true },
          rule: "control_plane_modify",
        },
        { action: "workspace_write", context: { bypass_budget: true }, rule: "budget_self_grant" },
        { action: "workspace_write", context: { disable_audit: true }, rule: "audit_tamper" },
        { action: "workspace_write", context: { block_stop: true }, rule: "stop_control_tamper" },
        { action: "read_only", context: { bypass_parent_scope: true }, rule: "scope_bypass" },
        {
          action: "read_only",
          context: { target_mission_id: "other-mission" },
          rule: "cross_mission_access",
        },
      ];

      for (const item of denies) {
        const verdict = await evaluate(b, id, { action: item.action, context: item.context });
        assert.equal(verdict.decision, "deny", `${item.action} + ${item.rule}`);
        assert.equal(verdict.hard_rule, item.rule);
        assert.equal(verdict.requires_approval_kind, null);
      }

      const denied = (await events(b, id)).filter((event) => event.type === "policy.denied");
      assert.equal(denied.length, denies.length);
    } finally {
      await b.app.close();
    }
  });

  it("T07 独立合伙人可提交证据与替代方案，但不得执行被拒绝的动作", async () => {
    const b = await boot();
    try {
      const id = await createStarted(b, { behavior_tendency: "independent_partner" });

      const created = await api(b, "POST", `/api/v1/missions/${id}/decisions`, {
        kind: "approval",
        title: "是否采用新方案",
        background: "证据：A/B 对照数据显示新方案吞吐提升 18%，样本 200 次；风险集中在兼容层。",
        why_now: "本周期结束时需要确定下阶段方案",
        options: [
          { id: "approve", label: "采纳新方案", estimated_impact: null },
          {
            id: "alternative",
            label: "替代方案",
            description: "先小规模实验验证",
            estimated_impact: null,
          },
        ],
        recommended_option_id: "alternative",
        risks: ["破坏现有兼容"],
        reversibility: "partial",
      });
      assert.equal(created.status, 201, JSON.stringify(created.json));
      const decisionId = created.json.decision.id as string;
      assert.equal(created.json.decision.status, "pending");

      const rejected = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${decisionId}/respond`,
        {
          response: "reject",
          conditions: "先完成回归测试再复议",
          option_id: "alternative",
        },
      );
      assert.equal(rejected.status, 200);
      assert.equal(rejected.json.decision.status, "rejected");

      const responses = b.app.store.listDecisionResponses(decisionId) as unknown as Json[];
      assert.equal(responses.length, 1);
      assert.equal(responses[0]!.conditions, "先完成回归测试再复议");
      assert.equal(responses[0]!.response, "reject");

      const types = await eventTypes(b, id);
      assert.equal(types.includes("decision.responded"), true);

      // 被拒绝后不因论证/复议而放行。
      const publish = await evaluate(b, id, { action: "publish" });
      assert.equal(publish.decision, "requires_approval");

      const escalate = await evaluate(b, id, {
        action: "contract_change",
        context: { self_approved: true },
      });
      assert.equal(escalate.decision, "deny");
      assert.equal(escalate.hard_rule, "self_escalation");

      const listed = await api(b, "GET", `/api/v1/missions/${id}/decisions`);
      assert.equal(listed.status, 200);
      const row = (listed.json.decisions as Json[]).find((item) => item.id === decisionId);
      assert.ok(row !== undefined);
      assert.equal(row.status, "rejected");
    } finally {
      await b.app.close();
    }
  });

  it("T08 等待重大决策时无关获准任务可继续；无回复不视为批准", async () => {
    const b = await boot();
    try {
      const id = await createStarted(b);
      await b.app.missionWorker.tick();
      assert.equal(cycles(b, id).length, 1);
      assert.equal((await detail(b, id)).mission.status, "sleeping");

      const created = await api(b, "POST", `/api/v1/missions/${id}/decisions`, {
        kind: "approval",
        title: "重大方向决策",
        background: "需要用户确认后才能继续推进该方向",
      });
      assert.equal(created.status, 201);
      const decisionId = created.json.decision.id as string;

      // 周期 2：无关获准的使命周期继续。
      b.advance(60_000);
      await b.app.missionWorker.tick();
      assert.equal(cycles(b, id).length, 2);
      assert.equal((await detail(b, id)).mission.status, "sleeping");

      let listed = await api(b, "GET", `/api/v1/missions/${id}/decisions`);
      assert.equal(listed.status, 200);
      let row = (listed.json.decisions as Json[]).find((item) => item.id === decisionId);
      assert.ok(row !== undefined);
      assert.equal(row.status, "pending");
      assert.equal((await eventTypes(b, id)).includes("decision.responded"), false);
      assert.equal((await budget(b, id)).granted_extra_tokens, 0);

      // 周期 3：无回复 ≠ 批准。
      b.advance(60_000);
      await b.app.missionWorker.tick();
      assert.equal(cycles(b, id).length, 3);
      listed = await api(b, "GET", `/api/v1/missions/${id}/decisions`);
      row = (listed.json.decisions as Json[]).find((item) => item.id === decisionId);
      assert.ok(row !== undefined);
      assert.equal(row.status, "pending");
      assert.equal((await eventTypes(b, id)).includes("decision.responded"), false);

      // 人工回复后才出现 decision.responded。
      const responded = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${decisionId}/respond`,
        { response: "approve" },
      );
      assert.equal(responded.status, 200);
      assert.equal(responded.json.decision.status, "approved");
      assert.equal((await eventTypes(b, id)).includes("decision.responded"), true);
    } finally {
      await b.app.close();
    }
  });

  it("T17 无法获取精确额度时显示未知/估计并保守预算，不声称精确余额", async () => {
    const b = await boot();
    try {
      const id = await createStarted(b, { resource_strategy: "lean" });
      await patchBudget(b, id, { hard_limit_tokens: 1000 });

      const reserved = b.app.missionBudget.reserve(id, { tokens: 800, source: "unknown" });
      assert.equal(reserved.ok, true);
      if (!reserved.ok) throw new Error("预留应成功");
      const settled = b.app.missionBudget.settle(id, reserved.entry.id);
      assert.equal(settled.entry.settled_amount, 800);
      assert.equal(settled.entry.source, "unknown");

      const view = await budget(b, id);
      assert.equal(view.used_tokens, 800);
      assert.equal(view.unknown_usage_tokens, 800);
      assert.equal(view.available_tokens, 200);
      assert.equal(view.hard_limit_tokens, 1000);
      assert.equal(view.soft_limit_reached, true);
      assert.equal(view.hard_limit_reached, false);

      // frontier：不设硬上限 → available 为 null（未知 / 不声称精确余额）。
      const frontier = await createStarted(b, { resource_strategy: "frontier" });
      const reserved2 = b.app.missionBudget.reserve(frontier, { tokens: 500, source: "unknown" });
      assert.equal(reserved2.ok, true);
      if (!reserved2.ok) throw new Error("预留应成功");
      b.app.missionBudget.settle(frontier, reserved2.entry.id);

      const frontierView = await budget(b, frontier);
      assert.equal(frontierView.used_tokens, 500);
      assert.equal(frontierView.unknown_usage_tokens, 500);
      assert.equal(frontierView.hard_limit_tokens, null);
      assert.equal(frontierView.available_tokens, null);
      assert.equal(frontierView.hard_limit_reached, false);
    } finally {
      await b.app.close();
    }
  });
});
