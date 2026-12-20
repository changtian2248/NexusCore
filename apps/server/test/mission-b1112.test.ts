// B11/B12 脚本化验收：证明 NexusCore 自己的入口、闭环、审批、盲审
// 接线，不冒充真模型端到端（真测证据单独在 scripts/tool-bridge）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ADAPTER_PROTOCOL_VERSION, type AdapterEvent, type AdapterRun, type AdapterRunInput, type HarnessAdapter, type HarnessDescriptor } from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const TOKEN = "test-token";
const apps: AppHandle[] = []; const dirs: string[] = [];
after(async () => { for (const a of apps) await a.close().catch(() => {}); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

class Scripted implements HarnessAdapter {
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  calls: AdapterRunInput[] = [];
  plans: unknown[] = [];
  intakeReplies: unknown[] = [];
  constructor(readonly id = "claude-code") {}
  async describe(): Promise<HarnessDescriptor> {
    return { id: this.id, name: this.id, description: "scripted", installed: true, version: "1", auth_state: "configured", availability: "ready", unavailable_reason: null,
      capabilities: { streaming: true, resume: true, cancel: true, models: true, slots: false, profiles: false, permission_modes: ["default", "plan", "read_only", "workspace"], efforts: ["low"] },
      models: [{ id: "m1", label: "M1", is_default: true }] };
  }
  run(input: AdapterRunInput): AdapterRun {
    this.calls.push(input);
    const self = this;
    async function* gen(): AsyncGenerator<AdapterEvent> {
      yield { type: "harness.session", data: { harness_session_id: `s-${input.session_id}` } };
      let text = "任务做完了：结果标记 RESULT-OK，文件没动。";
      if (input.text.includes("NEXUSCORE_MISSION_INTAKE_V1")) text = "```json\n" + JSON.stringify(self.intakeReplies.shift()) + "\n```";
      else if (input.text.includes("NEXUSCORE_FRESH_EYES_V1")) text = "```json\n" + JSON.stringify({ summary: "进度真实但证据偏薄", findings: [{ title: "补证据", category: "evidence", severity: "medium", observation: "任务结果没附可核验引用", evidence: "材料里的任务结果", impact: "可能自欺", suggestion: "下一轮补引用", confidence: 0.8 }] }) + "\n```";
      else if (input.text.includes("NEXUSCORE_LEAD_PLAN_V1")) text = "```json\n" + JSON.stringify(self.plans.shift()) + "\n```";
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: text } };
      yield { type: "usage", data: { usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, total_tokens: 150, source: "provider", final: true } } };
    }
    return { events: gen(), cancel: async () => {} };
  }
}

async function boot(adapter = new Scripted()) {
  const dir = mkdtempSync(join(tmpdir(), "nxc-b1112-")); dirs.push(dir);
  const app = await createApp({ ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN }, [adapter],
    { teams: { startWorker: false }, missions: { startWorker: false }, nxmAutomation: { startWorker: false }, ct4: { pollIntervalMs: 5 } });
  app.memoryTakeover.patchSettings({ default_mode: "compat" });
  apps.push(app);
  const a = app.server.app.server.address() as { port: number };
  const base = `http://127.0.0.1:${a.port}`;
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: await r.json() as Json };
  };
  return { app, api, adapter, dir };
}

const contract = (o: Json = {}) => ({
  title: "把笔记整理成册", purpose: "长期整理", objective: "整理完 10 篇",
  metrics: [{ name: "完成篇数", baseline: "0", target: "10", unit: "篇" }],
  deadline: null, review_interval: null, scope: ["笔记目录"], non_goals: ["不改原文观点"],
  wake_policy: { mode: "agent_decides", min_cooldown_seconds: 60, interval_seconds: null, max_next_wake_days: 30, timezone: "Asia/Shanghai" },
  completion_policy: { on_target: "complete", on_behind: "replan", on_deadline: "report" },
  decision_authority: "autonomous_operation", behavior_tendency: "independent_partner", resource_strategy: "lean",
  stop_conditions: ["全部整理完"], autonomous_decisions: ["派任务"], must_ask_user: ["删除原文"],
  max_team_members: 3, allow_autonomous_rebind: false, fresh_eyes_every_cycles: null, ...o,
});
const plan = (o: Json = {}) => ({ schema_version: 1, summary: "本轮", assessment: { status: "on_track", progress_note: "", metric_updates: [] },
  tasks: [], decisions: [], budget_increase_request: null, memory_updates: [], next_wake_seconds: 60, complete: false, ...o });

describe("B11/B12 使命入口与闭环", () => {
  it("一句愿景追问成契约，lead 本人组队派活，盲审和反馈回流三周期", async () => {
    const { app, api, adapter } = await boot();
    adapter.intakeReplies.push(
      { questions: ["成功用什么指标量？", "预算多少？"], draft: null, suggested_budget: null },
      { questions: [], draft: contract(), suggested_budget: { hard_limit_tokens: 5_000_000, period: "weekly" } },
    );
    const started = await api("POST", "/api/v1/mission-intakes", { vision: "帮我把笔记长期整理好", harness_id: "claude-code", timezone: "Asia/Shanghai" });
    assert.equal(started.status, 201, JSON.stringify(started.json));
    assert.equal(started.json.intake.questions.length, 2);
    assert.ok(started.json.intake.missing.includes("contract_draft"));
    const intakeId = started.json.intake.id; const sessionId = started.json.intake.session_id;
    const answered = await api("POST", `/api/v1/mission-intakes/${intakeId}/answer`, { text: "10 篇，周预算五百万，就按建议" });
    assert.equal(answered.json.intake.status, "ready", JSON.stringify(answered.json));
    assert.deepEqual(answered.json.intake.missing, []);
    const confirmed = await api("POST", `/api/v1/mission-intakes/${intakeId}/confirm`, { start: true });
    assert.equal(confirmed.status, 201, JSON.stringify(confirmed.json));
    const mission = confirmed.json.mission;
    // 接缝5：lead 就是谈契约那个会话本人，还在普通列表里。
    assert.equal(mission.lead_session_id, sessionId);
    assert.equal(mission.lead_mode, "lead_chat");
    assert.equal(app.store.getSession(sessionId)?.kind, "user_chat");
    assert.ok(app.store.listSessions().some((s) => s.id === sessionId));
    assert.equal(app.missionBudget.getView(mission.id).hard_limit_tokens, 5_000_000);

    adapter.plans.push(plan({
      summary: "组队并派活",
      new_members: [
        { key: "a", name: "整理员", brief: "整理笔记" },
        { key: "b", name: "校对员", brief: "校对" },
        { key: "c", name: "超员", brief: "上限外的人" },
      ],
      tasks: [{ key: "t1", title: "整理第一批", description: "整理两篇", acceptance: "有结果", priority: "high", evidence_sources: ["契约指标"], assignee_key: "a", budget_tokens: 100_000 }],
      rebind_requests: [],
    }));
    await app.missionWorker.tick();
    const team = app.store.listTeamMembers(mission.team_id ?? app.store.getMission(mission.id)!.team_id!);
    assert.equal(team.filter((m) => !m.removed_at).length, 3); // lead+2，第三个超上限进审批
    const approvals = app.teams.listApprovals(team[0]!.team_id);
    assert.ok(approvals.some((x) => x.kind === "spawn_member" && x.status === "pending"));
    const tasks1 = app.store.listTeamTasks(team[0]!.team_id);
    assert.equal(tasks1[0]?.budget_tokens, 100_000);
    assert.equal(tasks1[0]?.assignee_member_id, team.find((m) => m.name === "整理员")?.id);

    await app.worker.tick();
    // 用户中途反馈 + 换绑申请（默认审批）+ 主动盲审
    const fb = await api("POST", `/api/v1/missions/${mission.id}/feedback`, { content: "优先整理红石那篇 CANARY-FEEDBACK", wake: true });
    assert.equal(fb.status, 201);
    const memberId = team.find((m) => m.name === "整理员")!.id;
    adapter.plans.push(plan({ summary: "看到结果和反馈", request_fresh_eyes: true,
      rebind_requests: [{ member_id: memberId, harness_id: "claude-code", model: "m1", reason: "演练换绑" }],
      tasks: [{ key: "t2", title: "红石篇", description: "按反馈优先", priority: "medium", assignee_member_id: memberId, feedback_ids: [fb.json.feedback.id] }] }));
    await app.missionWorker.tick();
    const planCalls = adapter.calls.filter((c) => c.text.includes("NEXUSCORE_LEAD_PLAN_V1"));
        assert.ok(planCalls[1]!.text.includes("CANARY-FEEDBACK"), "反馈真进下一周期");
        assert.ok(planCalls[1]!.text.includes("整理第一批"));
    assert.equal(app.store.getFeedbackItem(fb.json.feedback.id)?.status, "consumed");
    const runs = app.store.listReviewRuns(mission.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.status, "completed", runs[0]?.report_summary ?? "");
    const isolation = JSON.parse(runs[0]!.isolation_json);
    assert.equal(isolation.independent, true, JSON.stringify(isolation.checks));
    assert.equal(isolation.checks.find((c: Json) => c.id === "file_view").status, "unverified");
    const reviewCall = adapter.calls.find((c) => c.text.includes("NEXUSCORE_FRESH_EYES_V1"))!;
    assert.ok(!reviewCall.text.includes("CANARY-FEEDBACK"), "盲审材料不带用户反馈/历史");
    assert.ok(app.teams.listApprovals(team[0]!.team_id).some((x) => x.kind === "rebind_member"));

    // 第三周期：审查发现回流给 lead
    await api("POST", `/api/v1/missions/${mission.id}/wake`, {});
    adapter.plans.push(plan({ summary: "回应审查", dissent: ["证据确实偏薄"] }));
    await app.missionWorker.tick();
    const calls3 = adapter.calls.filter((c) => c.text.includes("NEXUSCORE_LEAD_PLAN_V1"));
    assert.ok(calls3[2]!.text.includes("补证据"), "审查发现真回流");
    assert.equal(app.store.listMissionCycles(mission.id).filter((c) => c.status === "completed").length, 3);
  });

  it("自报 complete 但指标没到不完成；用户带条件回复真触发下一周期", async () => {
    const { app, api, adapter } = await boot();
    const created = await api("POST", "/api/v1/missions", { ...contract(), lead: { mode: "lead_chat", harness_id: "claude-code" }, budget: { hard_limit_tokens: 5_000_000, period: "weekly" } });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const id = created.json.mission.id;
    await api("POST", `/api/v1/missions/${id}/start`, {});
    adapter.plans.push(plan({ summary: "我觉得做完了", complete: true, assessment: { status: "achieved", progress_note: "", metric_updates: [{ name: "完成篇数", current: "3" }] } }));
    await app.missionWorker.tick();
    assert.equal(app.store.getMission(id)?.status, "waiting_approval");
    const decision = app.store.listDecisions(id, { status: "pending" })[0]!;
    assert.ok(decision.title.includes("指标没核过"));
    const res = await api("POST", `/api/v1/missions/${id}/decisions/${decision.id}/respond`, { response: "approve", option_id: "continue", conditions: "先补红石篇 CONDITION-X" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(app.store.getMission(id)?.status, "ready");
    adapter.plans.push(plan({ summary: "按条件继续" }));
    await app.missionWorker.tick();
    const calls = adapter.calls.filter((c) => c.text.includes("NEXUSCORE_LEAD_PLAN_V1"));
    assert.ok(calls[1]!.text.includes("CONDITION-X"), "决定条件全文回流");
  });

  it("连着空转真降频休眠", async () => {
    const { app, api, adapter } = await boot();
    const created = await api("POST", "/api/v1/missions", { ...contract(), lead: { mode: "lead_chat", harness_id: "claude-code" } });
    const id = created.json.mission.id;
    await api("POST", `/api/v1/missions/${id}/start`, {});
    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
      if (i > 0) await api("POST", `/api/v1/missions/${id}/wake`, {});
      adapter.plans.push(plan({ summary: "没什么值得做的" }));
      const before = Date.now();
      await app.missionWorker.tick();
      delays.push(Date.parse(app.store.getMission(id)!.next_wake_at!) - before);
    }
    assert.ok(delays[1]! > delays[0]! * 1.5, JSON.stringify(delays));
    assert.ok(delays[2]! > delays[1]! * 1.5, JSON.stringify(delays));
    assert.ok(app.store.listMissionCycles(id)[2]?.summary?.includes("降频休眠"));
  });

  it("隔离不过的家阻止盲审，明写才降级普通复核；派生激活真入队", async () => {
    const { app, api } = await boot(new Scripted("scripted"));
    const created = await api("POST", "/api/v1/missions", { ...contract(), lead: { mode: "lead_chat", harness_id: "scripted" } });
    const id = created.json.mission.id;
        const blocked = await api("POST", `/api/v1/missions/${id}/fresh-eyes/run`, { harness_id: "scripted" });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    const downgraded = await api("POST", `/api/v1/missions/${id}/fresh-eyes/run`, { harness_id: "scripted", allow_downgrade: true });
    assert.equal(downgraded.status, 201, JSON.stringify(downgraded.json));
    assert.equal(downgraded.json.review_run.isolation.independent, false);
    assert.equal(downgraded.json.review_run.status, "completed");

    const leadAgentId = app.store.getMission(id)!.lead_agent_id!;
    const scopeId = `scope_mission_${id}`;
    const mk = (title: string) => app.memory.upsertEntry({ kind: "owner" }, { scope_id: scopeId, type: "project", title, summary: title, body_md: title + "-BODY", tags: [], source_refs: [], idempotency_key: title, change_reason: "test" }).entry.id;
    const selected = mk("选中的经验"); mk("没选的经验");
    const derived = await api("POST", `/api/v1/agents/${leadAgentId}/derive`, { mission_id: id, name: "派生员", inherit_entry_ids: [selected] });
    assert.equal(derived.status, 201, JSON.stringify(derived.json));
        const activated = await api("POST", `/api/v1/agents/${derived.json.agent.id}/activate`, {});
    assert.equal(activated.status, 200, JSON.stringify(activated.json));
    assert.ok(activated.json.session_id && activated.json.team_member_id);
    const handoff = app.store.getSession(activated.json.session_id)?.pending_handoff ?? "";
    assert.ok(handoff.includes("选中的经验"));
    assert.ok(!handoff.includes("没选的经验"));
  });
});
