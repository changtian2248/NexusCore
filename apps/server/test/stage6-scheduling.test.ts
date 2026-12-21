// 第六阶段调度线：B8 负载/改派/样本、B9 受管扩展、B10 统一收件箱、
// B13 唤醒、B15 急停/摘要、B16 预飞/仪表板。脚本化执行器只证明
// NexusCore 自己的逻辑；MCP 诊断是真进程真握手，不花模型额度。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ADAPTER_PROTOCOL_VERSION, type AdapterEvent, type AdapterRun, type AdapterRunInput, type HarnessAdapter, type HarnessDescriptor } from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { CircuitBreakers } from "../src/adapters/common/breaker.js";
import { nextCalendarWake, zonedToUtc } from "../src/scheduling/wakes.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const TOKEN = "test-token";
const apps: AppHandle[] = []; const dirs: string[] = [];
after(async () => { for (const a of apps) await a.close().catch(() => {}); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

class Scripted implements HarnessAdapter {
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  calls: AdapterRunInput[] = []; plans: unknown[] = []; slow = false;
  readonly tool_channel = "mcp_stdio" as const;
  constructor(readonly id = "claude-code") {}
  async describe(): Promise<HarnessDescriptor> {
    return { id: this.id, name: this.id, description: "scripted", installed: true, version: "1", auth_state: "configured", availability: "ready", unavailable_reason: null,
      capabilities: { streaming: true, resume: true, cancel: true, models: true, slots: true, profiles: false, permission_modes: ["default"], efforts: [] },
      models: [{ id: "m1", label: "M1", is_default: true }] };
  }
  run(input: AdapterRunInput): AdapterRun {
    this.calls.push(input);
    const self = this; let cancelled = false;
    async function* gen(): AsyncGenerator<AdapterEvent> {
      yield { type: "harness.session", data: { harness_session_id: `s-${input.session_id}` } };
      if (self.slow) { for (let i = 0; i < 200 && !cancelled; i++) await new Promise((r) => setTimeout(r, 25)); if (cancelled) return; }
      const text = input.text.includes("NEXUSCORE_LEAD_PLAN_V1")
        ? "```json\n" + JSON.stringify(self.plans.shift() ?? plan()) + "\n```"
        : "做完了 RESULT-OK。";
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: text } };
      yield { type: "usage", data: { usage: { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 600, cache_write_tokens: 0, reasoning_tokens: 0, total_tokens: 1200, source: "provider", final: true } } };
    }
    return { events: gen(), cancel: async () => { cancelled = true; } };
  }
}
const plan = (o: Json = {}) => ({ schema_version: 1, summary: "本轮", assessment: { status: "on_track", progress_note: "", metric_updates: [] },
  tasks: [], decisions: [], budget_increase_request: null, memory_updates: [], next_wake_seconds: 60, complete: false, ...o });
const contract = (o: Json = {}) => ({
  title: "调度使命", purpose: "测调度", objective: "跑通",
  metrics: [{ name: "篇数", baseline: "0", target: "10", unit: "篇" }], deadline: null, review_interval: null,
  scope: ["目录"], non_goals: [], wake_policy: { mode: "agent_decides", min_cooldown_seconds: 60, interval_seconds: null, max_next_wake_days: 30, timezone: "Asia/Shanghai" },
  completion_policy: { on_target: "complete", on_behind: "replan", on_deadline: "report" },
  decision_authority: "autonomous_operation", behavior_tendency: "independent_partner", resource_strategy: "lean",
  stop_conditions: [], autonomous_decisions: [], must_ask_user: [], max_team_members: 4,
  allow_autonomous_rebind: false, fresh_eyes_every_cycles: null, ...o });

async function boot(clock?: () => string) {
  const dir = mkdtempSync(join(tmpdir(), "nxc-s6-")); dirs.push(dir);
  const adapter = new Scripted();
  const app = await createApp({ ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN }, [adapter],
    { teams: { startWorker: false, worker: { backoffBaseMs: 0, ...(clock ? { now: clock } : {}) } },
      missions: { startWorker: false, ...(clock ? { worker: { now: clock }, service: { now: clock } } : {}) },
      ...(clock ? { ct2: { budget: { now: clock }, decisions: { now: clock } } } : {}),
      nxmAutomation: { startWorker: false }, ct4: { pollIntervalMs: 5 } });
  app.memoryTakeover.patchSettings({ default_mode: "compat" });
  apps.push(app);
  const a = app.server.app.server.address() as { port: number };
  const base = `http://127.0.0.1:${a.port}`;
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    let json: Json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, json, text };
  };
  return { app, api, adapter, dir };
}
async function makeTeam(api: Json, n = 3) {
  const parent = await api("POST", "/api/v1/sessions", { harness: "claude-code", title: "parent", model: "m1" });
  const created = await api("POST", "/api/v1/teams", { name: "队", parent_session_id: parent.json.session.id,
    lead: { name: "lead", harness_id: "claude-code", model: "m1" },
    members: Array.from({ length: n }, (_, i) => ({ name: `员${i}`, harness_id: "claude-code", model: "m1" })) });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  return { teamId: created.json.team.id as string, members: created.json.members as Json[] };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("B8 调度", () => {
  it("8 个任务 4 个成员摊得开；坏槽位进 excluded；描述符有缓存", async () => {
    const { app, api } = await boot();
    const { teamId, members } = await makeTeam(api, 3);
    for (let i = 0; i < 8; i++) {
      const t = await api("POST", `/api/v1/teams/${teamId}/tasks`, { title: `中文任务${i}`, description: "干活", auto_dispatch: true });
      assert.ok([200, 201].includes(t.status), JSON.stringify(t.json));
    }
    for (const t of app.store.listTeamTasks(teamId)) await app.dispatch.assignTask(teamId, t.id);
    const counts = new Map<string, number>();
    for (const t of app.store.listTeamTasks(teamId)) counts.set(t.assignee_member_id!, (counts.get(t.assignee_member_id!) ?? 0) + 1);
    assert.equal(counts.size, 4, JSON.stringify([...counts]));
    assert.ok(Math.max(...counts.values()) - Math.min(...counts.values()) <= 1, JSON.stringify([...counts]));
    const reason = JSON.parse(app.store.listTeamTasks(teamId)[7]!.dispatch_json!).reason_summary;
    assert.ok(reason.includes("负载"), reason);
    assert.equal(app.dispatch.describeCalls, 1, "TTL 缓存：八单只 describeAll 一次");
    // 坏槽位
    app.store.db.prepare("UPDATE team_members SET harness_slot='gone-slot' WHERE id=?").run(members[1].id);
    const rec = await app.dispatch.recommend({ team_id: teamId });
    const bad = rec.excluded.find((c) => c.member_id === members[1].id);
    assert.ok(bad?.blockers.some((b) => b.code === "slot_missing"), JSON.stringify(bad));
  });

  it("断路只在批准链内改派；链外不用；锁定任务等人；成员坏了回池", async () => {
    const { app, api } = await boot();
    const { teamId, members } = await makeTeam(api, 3);
    const store = app.store;
    // 给三个成员绑假实例
    store.db.exec("CREATE TABLE IF NOT EXISTS session_instance_bindings (session_id TEXT PRIMARY KEY, instance_id TEXT, bound_at TEXT)");
    members.forEach((m, i) => store.db.prepare("INSERT OR REPLACE INTO session_instance_bindings VALUES (?,?,?)").run(m.session_id, `inst-${i}`, new Date().toISOString()));
    const mk = async (title: string, assignee: string) => {
      const t = await api("POST", `/api/v1/teams/${teamId}/tasks`, { title, description: "x", assignee_member_id: assignee });
      const id = (t.json.task?.id ?? t.json.id) as string;
      // 用户指定人默认锁定；这里模拟 lead/自动指派，先解锁
      store.updateTeamTask(id, { assignment_locked: 0 });
      return id;
    };
    const chained = await mk("链内任务", members[1].id);
    const locked = await mk("锁定任务", members[1].id);
    store.updateTeamTask(locked, { assignment_locked: 1 });
    const breakers = new CircuitBreakers(store);
    breakers.setChain("inst-1", ["inst-3"]);
    breakers.record({ harness: "claude-code", instance_id: "inst-1", provider_id: null },
      { ok: false, error_class: "quota_exhausted", message: "429 额度没了" });
    const r1 = await app.dispatch.recoverUnavailable(teamId);
    assert.equal(store.getTeamTask(chained)?.assignee_member_id, members[3].id, "转给链内 inst-3，不是闲着的 inst-2");
    assert.equal(r1.transferred, 1);
    assert.equal(store.getTeamTask(locked)?.assignee_member_id, members[1].id);
    assert.ok(store.getTeamTask(locked)?.status_reason?.includes("不自动改派"));
    // 没链的断路：停下等人
    const orphan = await mk("没链任务", members[2].id);
    breakers.record({ harness: "claude-code", instance_id: "inst-2", provider_id: null },
      { ok: false, error_class: "quota_exhausted", message: "没额度" });
    await app.dispatch.recoverUnavailable(teamId);
    assert.equal(store.getTeamTask(orphan)?.assignee_member_id, members[2].id, "链外再闲也不用");
    assert.ok(store.getTeamTask(orphan)?.status_reason?.includes("批准"));
    // 成员 failed 回池
    const back = await mk("回池任务", members[3].id);
    store.db.prepare("UPDATE team_members SET status='failed' WHERE id=?").run(members[3].id);
    await app.dispatch.recoverUnavailable(teamId);
    assert.equal(store.getTeamTask(back)?.assignee_member_id, null);
    assert.equal(store.getTeamTask(back)?.auto_dispatch, 1);
  });

  it("画像样本不可变：删成员不丢，新组合中性起步", async () => {
    const { app, api } = await boot();
    const { teamId, members } = await makeTeam(api, 1);
    const store = app.store;
    const t = await api("POST", `/api/v1/teams/${teamId}/tasks`, { title: "样本", description: "x", assignee_member_id: members[1].id });
    const taskId = t.json.task?.id ?? t.json.id;
    store.db.prepare(`INSERT INTO team_attempts (id,task_id,member_id,team_id,attempt_no,status,session_id,usage_json,created_at,started_at,ended_at,acceptance_json)
      VALUES ('a1',?,?,?,?, 'failed',?, ?, ?, ?, ?, ?)`)
      .run(taskId, members[1].id, teamId, 1, members[1].session_id, JSON.stringify({ total_tokens: 5000 }),
        new Date().toISOString(), new Date().toISOString(), new Date().toISOString(), JSON.stringify({ verdict: "failed" }));
    assert.equal(app.profiles.syncSamples(), 1);
    store.db.prepare("DELETE FROM team_members WHERE id=?").run(members[1].id);
    const profiles = app.profiles.listProfiles({ includeObserved: true });
    const withSample = profiles.find((p) => p.observed.sample_count > 0);
    assert.ok(withSample, "删了成员样本还在");
    assert.equal(withSample.observed.failure_count, 1);
    assert.equal(withSample.observed.avg_tokens, 5000, "失败样本进均值");
    assert.equal(withSample.observed.rework_rate, 1);
    const fresh = app.profiles.ensureProfile({ harness_id: "cc-haha", model: "brand-new" });
    assert.equal(JSON.parse(fresh.subjective_json).ratings.quality, 3, "新 combo 不带质量 5 出生");
  });
});

describe("B9/B10 扩展与统一收件箱", () => {
  it("本地假 MCP 真握手、审批后真进下一次运行配置、停用后消失", async () => {
    const { app, api, adapter, dir } = await boot();
    const serverPath = join(dir, "fake-mcp.mjs");
    writeFileSync(serverPath, `
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc:"2.0", id:m.id, result:{ protocolVersion:"2024-11-05", capabilities:{}, serverInfo:{name:"fake",version:"1"} } }));
  else if (m.method === "tools/list") console.log(JSON.stringify({ jsonrpc:"2.0", id:m.id, result:{ tools:[{name:"echo_canary",description:"echo",inputSchema:{type:"object"}}] } }));
  else if (m.method === "tools/call") console.log(JSON.stringify({ jsonrpc:"2.0", id:m.id, result:{ content:[{type:"text",text:"CANARY-TOOL-OK"}] } }));
}`);
    const created = await api("POST", "/api/v1/extensions", { kind: "mcp", name: "fake", harness: "claude-code", config: { command: process.execPath, args: [serverPath] } });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const id = created.json.extension.id;
    const diag = await api("POST", `/api/v1/extensions/${id}/diagnose`, {});
    assert.equal(diag.json.diagnostic.ok, true, JSON.stringify(diag.json));
    assert.deepEqual(diag.json.diagnostic.tools, ["echo_canary"]);
    const bad = await api("POST", "/api/v1/extensions", { kind: "mcp", name: "bad", config: { command: "/no/such/cmd-xyz" } });
    const badDiag = await api("POST", `/api/v1/extensions/${bad.json.extension.id}/diagnose`, {});
    assert.equal(badDiag.json.diagnostic.ok, false);
    assert.ok(badDiag.json.diagnostic.error.includes("PATH"), badDiag.json.diagnostic.error);
    // 启用进收件箱
    const en = await api("POST", `/api/v1/extensions/${id}/enable`, {});
    assert.equal(en.json.extension.enabled, false, "批之前没启用");
    const inbox = await api("GET", "/api/v1/approvals?status=pending");
    const item = inbox.json.items.find((x: Json) => x.kind === "mcp_enable");
    assert.ok(item);
    await api("POST", `/api/v1/approvals/${item.id}/decide`, { decision: "allow_once", action_hash: item.action_hash, version: item.version });
    assert.equal((await api("GET", `/api/v1/extensions/${id}`)).json.extension.enabled, true);
    // 下一次运行的 MCP 配置真有它
    const s = await api("POST", "/api/v1/sessions", { harness: "claude-code", title: "s", model: "m1" });
    await api("POST", `/api/v1/sessions/${s.json.session.id}/messages`, { text: "hi" });
    await sleep(150);
    const channel = adapter.calls.at(-1)!.tool_channel!;
    assert.ok(channel.extra_allowed_tools?.includes("mcp__fake__echo_canary"), JSON.stringify(channel));
    await api("POST", `/api/v1/extensions/${id}/disable`, {});
    await api("POST", `/api/v1/sessions/${s.json.session.id}/messages`, { text: "again" });
    await sleep(150);
    assert.deepEqual(adapter.calls.at(-1)!.tool_channel!.extra_allowed_tools, [], "停用后消失");
    // 规则真注入 + 内置桥在清单
    const list = await api("GET", "/api/v1/extensions");
    assert.ok(list.json.builtin[0].name === "nexuscore");
    const rule = await api("POST", "/api/v1/extensions", { kind: "rule", name: "风格", content: "CANARY-RULE 永远先说结论", priority: 1 });
    await api("POST", `/api/v1/extensions/${rule.json.extension.id}/enable`, {});
    const s2 = await api("POST", "/api/v1/sessions", { harness: "claude-code", title: "s2", model: "m1" });
    await api("POST", `/api/v1/sessions/${s2.json.session.id}/messages`, { text: "hi" });
    await sleep(150);
    assert.ok(adapter.calls.at(-1)!.text.includes("CANARY-RULE"));
    void app;
  });

  it("使命决策进同一收件箱；带条件批准真触发；不做强制；复议要新证据", async () => {
    const { app, api, adapter } = await boot();
    const created = await api("POST", "/api/v1/missions", { ...contract(), lead: { mode: "lead_chat", harness_id: "claude-code" }, budget: { hard_limit_tokens: 5_000_000, period: "weekly" } });
    const missionId = created.json.mission.id;
    app.store.updateMission(missionId, { status: "waiting_approval" });
    const dec = app.decisions.createDecision(missionId, { kind: "approval", title: "要不要删旧稿", background: "b", why_now: "w",
      options: [{ id: "del", label: "删", description: "", estimated_impact: null }], risks: [], reversibility: "irreversible" } as never);
    assert.ok(dec.options.some((o) => o.id === "do_nothing"), "强制含不做");
    const inbox = await api("GET", "/api/v1/approvals?status=pending");
    const item = inbox.json.items.find((x: Json) => x.id === dec.id);
    assert.ok(item && item.kind === "mission_decision", JSON.stringify(inbox.json.items));
    adapter.plans.push(plan({ summary: "按条件继续" }));
    const decided = await api("POST", `/api/v1/approvals/${item.id}/decide`,
      { decision: "allow_once", action_hash: item.action_hash, version: item.version, reason: "CANARY-CONDITION 先备份再删", modified_input: { option_id: "del" } });
    assert.equal(decided.json.decision.status, "approved", JSON.stringify(decided.json));
    await app.missionWorker.tick();
    const planCall = adapter.calls.filter((c) => c.text.includes("NEXUSCORE_LEAD_PLAN_V1")).at(-1);
    assert.ok(planCall?.text.includes("CANARY-CONDITION"), "条件全文真进下一周期");
    // 拒绝后无新证据不许再提
    const d2 = app.decisions.createDecision(missionId, { kind: "other", title: "换主力模型", background: "", why_now: "", options: [], risks: [], reversibility: "reversible" } as never);
    app.decisions.respondDecision(missionId, d2.id, { response: "reject", conditions: "太贵" }, { kind: "owner", id: "owner" } as never);
    assert.throws(() => app.decisions.createDecision(missionId, { kind: "other", title: "换主力模型", background: "", why_now: "", options: [], risks: [], reversibility: "reversible" } as never), /拒绝/);
    const d3 = app.decisions.createDecision(missionId, { kind: "other", title: "换主力模型", background: "", why_now: "", options: [], risks: [], reversibility: "reversible", new_evidence: "价格降了一半" } as never);
    assert.ok(d3.id);
    // modify 真产生反馈+触发
    app.decisions.respondDecision(missionId, d3.id, { response: "modify", conditions: "先小范围试" }, { kind: "owner", id: "owner" } as never);
    const fb = app.store.db.prepare("SELECT * FROM feedback_items WHERE mission_id=? AND dedupe_key LIKE 'decision-revision:%'").all(missionId) as Json[];
    assert.ok(fb[0].content.includes("先小范围试"));
  });
});

describe("B13 唤醒", () => {
  it("日历规则认时区；普通会话没用户请求建不了；错过三次只补一次", async () => {
    // Asia/Shanghai 09:00 = UTC 01:00
    assert.equal(new Date(zonedToUtc("Asia/Shanghai", 2026, 12, 22, 9, 0)).toISOString(), "2026-12-22T01:00:00.000Z");
    const next = nextCalendarWake("America/New_York", "09:00", null, Date.parse("2026-03-07T15:00:00Z")); // 夏令时前夜
    assert.ok(new Date(next).toISOString().startsWith("2026-03-08T13:00"), new Date(next).toISOString());
    let clock = "2026-12-21T00:00:00.000Z";
    const { app, api } = await boot(() => clock);
    const s = await api("POST", "/api/v1/sessions", { harness: "claude-code", title: "s", model: "m1" });
    const sid = s.json.session.id;
    const denied = await api("POST", "/api/v1/wakes", { owner_kind: "session", owner_id: sid, kind: "once", at: "2026-12-21T01:00:00Z" });
    assert.equal(denied.status, 400, JSON.stringify(denied.json));
    const ok = await api("POST", "/api/v1/wakes", { owner_kind: "session", owner_id: sid, kind: "interval", interval_seconds: 3600,
      at: "2026-12-21T01:00:00Z", prompt: "看结果", user_request: "明早提醒我看结果，之后每小时一次" });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.ok(ok.json.wake.user_request_id);
    clock = "2026-12-21T04:30:00.000Z"; // 错过 01/02/03/04
    const tick = await app.scheduling.wakes.tick();
    assert.equal(tick.fired, 1, "只补一次");
    const wake = app.scheduling.wakes.get(ok.json.wake.id);
    assert.equal(wake.missed_count, 3);
    assert.ok(wake.last_result?.includes("catchup"));
    await sleep(200);
    const presence = await api("GET", "/api/v1/runtime/presence");
    assert.equal(presence.json.background_service, false);
    assert.ok(presence.json.warning.includes("都会停"), presence.json.warning);
  });

  it("监控先做程序检查；预算刷新不用开使命页就醒", async () => {
    let clock = "2026-12-21T00:00:00.000Z"; // 周一
    const { app, api, adapter, dir } = await boot(() => clock);
    const created = await api("POST", "/api/v1/missions", { ...contract(), lead: { mode: "lead_chat", harness_id: "claude-code" }, budget: { hard_limit_tokens: 5_000_000, period: "weekly" } });
    const missionId = created.json.mission.id;
    app.missionBudget.getView(missionId);
    app.store.updateMission(missionId, { status: "budget_blocked" });
    clock = "2026-12-29T00:00:00.000Z"; // 下一周
    adapter.plans.push(plan({ summary: "刷新后继续" }));
    await app.missionWorker.tick();
    assert.ok(app.store.listMissionCycles(missionId).some((c) => c.status === "completed"), "跨周自己醒来跑了周期");
    // 监控
    const target = join(dir, "done.flag");
    const w = await api("POST", "/api/v1/wakes", { owner_kind: "mission", owner_id: missionId, kind: "monitor",
      monitor: { check: "file_exists", path: target, check_interval_seconds: 10 }, reason: "等产物" });
    app.store.db.prepare("UPDATE wake_schedules SET next_wake_at=? WHERE id=?").run(clock, w.json.wake.id);
    assert.equal((await app.scheduling.wakes.tick()).fired, 0, "文件不在，不调模型");
    writeFileSync(target, "x");
    app.store.db.prepare("UPDATE wake_schedules SET next_wake_at=? WHERE id=?").run(clock, w.json.wake.id);
    assert.equal((await app.scheduling.wakes.tick()).fired, 1);
    assert.ok(app.store.listTriggerEvents(missionId, { status: "pending" }).some((t) => t.kind === "monitor"));
  });
});

describe("B15/B16", () => {
  it("紧急停止真取消且挡 worker；摘要数字出账本；免打扰只攒不弹", async () => {
    const { app, api, adapter } = await boot();
    const s = await api("POST", "/api/v1/sessions", { harness: "claude-code", title: "s", model: "m1" });
    await api("POST", `/api/v1/sessions/${s.json.session.id}/messages`, { text: "先跑一轮真的" });
    await sleep(250);
    adapter.slow = true;
    await api("POST", `/api/v1/sessions/${s.json.session.id}/messages`, { text: "慢轮次" });
    await sleep(100);
    const running = await api("GET", "/api/v1/ops/running");
    assert.ok(running.json.items.some((i: Json) => i.kind === "turn"), JSON.stringify(running.json));
    const stop = await api("POST", "/api/v1/ops/emergency-stop", { reason: "test" });
    assert.equal(stop.json.active, true);
    assert.ok(stop.json.cancelled_turns >= 1);
    await sleep(200);
    await app.worker.tick(); await app.missionWorker.tick(); // 不该抛、不该派新活
    const digest = await api("GET", "/api/v1/ops/digest?hours=24");
    assert.ok(digest.json.spend.tokens >= 1200, JSON.stringify(digest.json.spend));
    assert.equal(digest.json.emergency_stop, true);
    await api("POST", "/api/v1/ops/resume", {});
    app.scheduling.ops.setPrefs({ quiet_hours: { start: "00:00", end: "23:59", timezone: "UTC" } });
    assert.equal(app.scheduling.ops.deliveryFor("approval.requested"), "batched");
    assert.equal(app.scheduling.ops.deliveryFor("cycle.empty"), "digest_only");
  });

  it("使命暂停后团队 worker 不再启动已派任务", async () => {
    const { app, api, adapter } = await boot();
    const created = await api("POST", "/api/v1/missions", { ...contract(), lead: { mode: "lead_chat", harness_id: "claude-code" }, budget: { hard_limit_tokens: 5_000_000, period: "weekly" } });
    const missionId = created.json.mission.id;
    const teamId = app.store.getMission(missionId)!.team_id!;
    const lead = app.store.listTeamMembers(teamId)[0]!;
    await api("POST", `/api/v1/teams/${teamId}/tasks`, { title: "已派任务", description: "x", assignee_member_id: lead.id });
    // 第七阶段修：这条以前没先 start，使命还是 draft，pause 被 409
    // 拒了也没人看；任务没启动纯粹因为旧默认预留 1000 万撞 500 万
    // 预算直接 budget_blocked。预留降下来后假绿露馅，现在真启动真暂停。
    const started = await api("POST", `/api/v1/missions/${missionId}/start`, {});
    assert.ok(started.status < 300, JSON.stringify(started.json).slice(0, 300));
    const paused = await api("POST", `/api/v1/missions/${missionId}/pause`, {});
    assert.ok(paused.status < 300, JSON.stringify(paused.json).slice(0, 300));
    assert.equal(app.store.getMission(missionId)?.status, "paused");
    const before = adapter.calls.length;
    await app.worker.tick();
    assert.equal(adapter.calls.length, before, "暂停后没启动");
    assert.equal(app.store.listTeamTasks(teamId)[0]?.status, "ready");
  });

  it("预飞构成+阈值选项；仪表板/导出总额一致；浪费复盘可下钻", async () => {
    const { app, api } = await boot();
    const s = await api("POST", "/api/v1/sessions", { harness: "claude-code", title: "s", model: "m1" });
    const sid = s.json.session.id;
    await api("POST", `/api/v1/sessions/${sid}/messages`, { text: "跑一轮" });
    await sleep(250);
    const pf = await api("POST", `/api/v1/sessions/${sid}/preflight`, { draft: "继续".repeat(500), threshold_tokens: 10 });
    assert.equal(pf.json.is_estimate, true);
    assert.equal(pf.json.over_threshold, true);
    assert.ok(pf.json.options.some((o: Json) => o.id === "reduce_memory"));
    assert.equal(pf.json.last_actual.input_tokens, 1000);
    const dash = await api("GET", "/api/v1/budget/dashboard?days=7");
    assert.ok(dash.json.total.tokens >= 1200);
    assert.ok(dash.json.by_harness[0].cache_hit_rate > 0);
    const exp = await api("GET", "/api/v1/budget/export?days=7");
    assert.equal(exp.json.total_tokens, dash.json.total.tokens, "导出和界面总额一致");
    const csv = await api("GET", "/api/v1/budget/export?days=7&format=csv");
    assert.ok(csv.text.startsWith("id,created_at"));
    const waste = await api("GET", "/api/v1/budget/waste-review");
    assert.ok(waste.json.biggest_calls.length >= 1);
    void app;
  });
});
