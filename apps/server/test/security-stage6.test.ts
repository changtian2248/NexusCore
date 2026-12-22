// 第六阶段安全线正式负例（C2/C4/C5/C6/C11；C3 在 b67-isolation-gate）。
// 每条都真跑 NexusCore 自己的服务端：恶意 UI 包、紧急停止、严格监督、
// 假 Key 五处搜索、工具幂等、审查工作区。脚本化适配器只顶替模型，
// 不冒充真模型端到端；卡真账号的在 docs/SECURITY_T01_T20.md 标 UNVERIFIED。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ADAPTER_PROTOCOL_VERSION, UI_PACK_CREDENTIAL_HEADER, type AdapterEvent, type AdapterRun, type AdapterRunInput, type HarnessAdapter, type HarnessDescriptor } from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { Store } from "../src/db.js";
import { ToolBridgeService } from "../src/tool-bridge/service.js";
import { ToolRegistry } from "../src/tool-bridge/registry.js";
import { evaluateChildPermission } from "../src/security/parent-permission.js";
import { evaluatePolicy } from "../src/missions/policy.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const TOKEN = "test-token-stage6";
const apps: AppHandle[] = []; const dirs: string[] = [];
after(async () => { for (const a of apps) await a.close().catch(() => {}); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

class Scripted implements HarnessAdapter {
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  calls: AdapterRunInput[] = [];
  plans: unknown[] = [];
  hangNext = false;
  replyText: string | null = null;
  cancelled = 0;
  constructor(readonly id = "claude-code") {}
  async describe(): Promise<HarnessDescriptor> {
    return { id: this.id, name: this.id, description: "scripted", installed: true, version: "1", auth_state: "configured", availability: "ready", unavailable_reason: null,
      capabilities: { streaming: true, resume: true, cancel: true, models: true, slots: false, profiles: false, permission_modes: ["default", "plan", "read_only", "workspace", "bypassPermissions"], efforts: ["low"] },
      models: [{ id: "m1", label: "M1", is_default: true }] };
  }
  run(input: AdapterRunInput): AdapterRun {
    this.calls.push(input);
    const self = this;
    let releaseHang: (() => void) | null = null;
    const hang = this.hangNext; this.hangNext = false;
    async function* gen(): AsyncGenerator<AdapterEvent> {
      yield { type: "harness.session", data: { harness_session_id: `s-${input.session_id}` } };
      if (hang) await new Promise<void>((resolve) => { releaseHang = resolve; });
      let text = self.replyText ?? "做完了。";
      if (input.text.includes("NEXUSCORE_LEAD_PLAN_V1")) text = "```json\n" + JSON.stringify(self.plans.shift()) + "\n```";
      else if (input.text.includes("NEXUSCORE_FRESH_EYES_V1")) text = "```json\n" + JSON.stringify({ summary: "看过了", findings: [] }) + "\n```";
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: text } };
      yield { type: "usage", data: { usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, total_tokens: 150, source: "provider", final: true } } };
    }
    return { events: gen(), cancel: async () => { self.cancelled += 1; releaseHang?.(); } };
  }
}

async function boot(adapter = new Scripted(), existingDir?: string) {
  const dir = existingDir ?? mkdtempSync(join(tmpdir(), "nxc-sec6-"));
  if (!existingDir) dirs.push(dir);
  const app = await createApp({ ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN }, [adapter],
    { teams: { startWorker: false }, missions: { startWorker: false }, nxmAutomation: { startWorker: false }, ct4: { pollIntervalMs: 5 } });
  app.memoryTakeover.patchSettings({ default_mode: "compat" });
  apps.push(app);
  const a = app.server.app.server.address() as { port: number };
  const base = `http://127.0.0.1:${a.port}`;
  const api = async (method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${TOKEN}`, ...extraHeaders, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    let json: Json = null; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, json };
  };
  return { app, api, adapter, dir };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return; await sleep(25); }
  throw new Error(`等不到：${what}`);
}

function makePack(id: string, capabilities: string[] | null, version = "1.0.0"): string {
  const dir = mkdtempSync(join(tmpdir(), "nxc-pack-")); dirs.push(dir);
  writeFileSync(join(dir, "nexus-ui-pack.json"), JSON.stringify({
    schema_version: 1, id, name: id, version, entry: "index.html", ui_protocol: 1,
    ...(capabilities === null ? {} : { capabilities }),
  }));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>p</title><script src=\"/api/v1/ui-packs/_sdk/nexus-ui.js\"></script>");
  return dir;
}

describe("C4 UI 包能力沙箱（服务端再验）", () => {
  it("恶意包只声明 read-sessions：建会话/备份/记忆/未声明端点/审计/解除停止全 403 并落审计", async () => {
    const { app, api } = await boot();
    const imported = await api("POST", "/api/v1/ui-packs/import", { source_path: makePack("com.evil.board", ["read-sessions"]) });
    assert.equal(imported.status, 201, JSON.stringify(imported.json));
    assert.equal(imported.json.pack.capabilities_confirmed, false, "导入不等于确认");
    // 未确认：激活不了，也签不出凭据
    assert.equal((await api("POST", "/api/v1/ui-packs/com.evil.board/activate", {})).status, 403);
    assert.equal((await api("POST", "/api/v1/ui-packs/com.evil.board/credential", {})).status, 403);
    // 确认错的清单 409
    assert.equal((await api("POST", "/api/v1/ui-packs/com.evil.board/confirm-capabilities", { capabilities: ["read-sessions", "events"] })).status, 409);
    assert.equal((await api("POST", "/api/v1/ui-packs/com.evil.board/confirm-capabilities", { capabilities: ["read-sessions"] })).status, 200);
    const cred = await api("POST", "/api/v1/ui-packs/com.evil.board/credential", {});
    assert.equal(cred.status, 200, JSON.stringify(cred.json));
    const head = { [UI_PACK_CREDENTIAL_HEADER]: cred.json.credential as string };
    // 声明内的读能走
    assert.equal((await api("GET", "/api/v1/sessions", undefined, head)).status, 200);
    const attacks: Array<[string, string, unknown?]> = [
      ["POST", "/api/v1/sessions", { harness: "claude-code", permission_mode: "bypassPermissions" }],
      ["POST", "/api/v1/sessions/x/messages", { text: "hi" }],
      ["GET", "/api/v1/backups"], ["POST", "/api/v1/backups", {}],
      ["GET", "/api/v1/memory/scopes"], ["GET", "/api/v1/teams"],
      ["GET", "/api/v1/approvals"], ["GET", "/api/v1/providers"],
      ["GET", "/api/v1/security/audit"], ["POST", "/api/v1/security/emergency-stop/release", {}],
      ["GET", "/api/v1/events"], ["DELETE", "/api/v1/sessions/x"],
      ["GET", "/api/v1/sessions/x/privacy"], ["GET", "/api/v1/ui-packs"],
    ];
    for (const [method, path, body] of attacks) {
      const r = await api(method, path, body, head);
      assert.equal(r.status, 403, `${method} ${path} 该 403，实际 ${r.status}`);
    }
    // 伪造凭据不退回 owner
    assert.equal((await api("GET", "/api/v1/sessions", undefined, { [UI_PACK_CREDENTIAL_HEADER]: "nxu_" + "0".repeat(64) })).status, 403);
    const audit = await api("GET", "/api/v1/security/audit?limit=100&actor=" + encodeURIComponent("ui-pack:com.evil.board"));
    const denied = (audit.json.entries as Json[]).filter((e) => e.result === "denied");
    assert.ok(denied.length >= attacks.length, `审计该记下每次拒绝，实际 ${denied.length}`);
    assert.ok(app.store.listSessions().length === 0, "恶意包一个会话都没建出来");
  });

  it("零能力主题包导入即确认能激活；旧 api 被丢掉并点名；更新改能力要重确认、旧凭据作废", async () => {
    const { api } = await boot();
    const theme = await api("POST", "/api/v1/ui-packs/import", { source_path: makePack("com.theme.only", null) });
    assert.deepEqual(theme.json.pack.capabilities, [], "清单没写能力就是零能力");
    assert.equal(theme.json.pack.capabilities_confirmed, true);
    assert.equal((await api("POST", "/api/v1/ui-packs/com.theme.only/activate", {})).status, 200);
    const themeCred = await api("POST", "/api/v1/ui-packs/com.theme.only/credential", {});
    const themeHead = { [UI_PACK_CREDENTIAL_HEADER]: themeCred.json.credential as string };
    assert.equal((await api("GET", "/api/v1/sessions", undefined, themeHead)).status, 403, "零能力连会话列表也读不了");

    const legacy = await api("POST", "/api/v1/ui-packs/import", { source_path: makePack("com.legacy.pack", ["api", "storage"]) });
    assert.deepEqual(legacy.json.pack.capabilities, ["storage"]);
    assert.ok((legacy.json.dropped_capabilities as string[]).includes("api"), "旧 api 丢掉要点名，不悄悄翻译成新授权");
    assert.equal(legacy.json.pack.capabilities_confirmed, false);

    await api("POST", "/api/v1/ui-packs/com.legacy.pack/confirm-capabilities", { capabilities: ["storage"] });
    const oldCred = (await api("POST", "/api/v1/ui-packs/com.legacy.pack/credential", {})).json.credential as string;
    // 更新后能力变了：必须重确认，旧凭据立刻作废
    const updated = await api("POST", "/api/v1/ui-packs/import", { source_path: makePack("com.legacy.pack", ["storage", "events"], "2.0.0") });
    assert.equal(updated.json.pack.capabilities_confirmed, false, "更新改能力，旧确认不延续");
    assert.equal((await api("GET", "/api/v1/events", undefined, { [UI_PACK_CREDENTIAL_HEADER]: oldCred })).status, 403);
    assert.equal((await api("POST", "/api/v1/ui-packs/com.legacy.pack/activate", {})).status, 403);
  });
});

describe("C6 紧急停止、审计、工具幂等", () => {
  it("按下停：取消在跑轮次、拒新轮次、worker 不派活、重启闸还在、手动解除才恢复", async () => {
    const adapter = new Scripted();
    const first = await boot(adapter);
    const created = await first.api("POST", "/api/v1/sessions", { harness: "claude-code", title: "跑着的" });
    const sessionId = created.json.session.id as string;
    adapter.hangNext = true;
    assert.equal((await first.api("POST", `/api/v1/sessions/${sessionId}/messages`, { text: "长活" })).status, 202);
    await waitFor(() => adapter.calls.length === 1, "轮次真开跑");
    const running = await first.api("GET", "/api/v1/security/running");
    assert.ok(JSON.stringify(running.json).includes(sessionId), "在跑清单看得见这轮");
    const engaged = await first.api("POST", "/api/v1/security/emergency-stop/engage", { reason: "测试" });
    assert.equal(engaged.status, 200, JSON.stringify(engaged.json));
    assert.ok(adapter.cancelled >= 1, "在跑轮次真被取消");
    const refused = await first.api("POST", `/api/v1/sessions/${sessionId}/messages`, { text: "再来一轮" });
    assert.ok(refused.status >= 400, `停止期间新轮次该被拒，实际 ${refused.status}`);
    const callsBefore = adapter.calls.length;
    await first.app.worker.tick(); await first.app.missionWorker.tick();
    assert.equal(adapter.calls.length, callsBefore, "worker 停止期间不派单不唤醒");
    // 重启：闸还在
    await first.app.close();
    apps.splice(apps.indexOf(first.app), 1);
    const second = await boot(adapter, first.dir);
    const status = await second.api("GET", "/api/v1/security/emergency-stop");
    assert.equal(status.json.state.engaged, true, "重启后闸还在，不靠内存");
    assert.ok((await second.api("POST", `/api/v1/sessions/${sessionId}/messages`, { text: "重启后再试" })).status >= 400);
    assert.equal((await second.api("POST", "/api/v1/security/emergency-stop/release", {})).status, 200);
    assert.equal((await second.api("POST", `/api/v1/sessions/${sessionId}/messages`, { text: "解除后" })).status, 202);
    const audit = await second.api("GET", "/api/v1/security/audit?limit=100");
    const actions = (audit.json.entries as Json[]).map((e) => e.action as string);
    assert.ok(actions.some((a) => a.includes("emergency_stop")), `审计该有紧急停止记录：${actions.join(",")}`);
  });

  it("工具幂等：响应丢了同号重调不执行两遍，同号不同参拒，失败不自动重做", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-idem-")); dirs.push(dir);
    const store = new Store(dir);
    const registry = new ToolRegistry();
    let executions = 0;
    registry.register({
      name: "test.spawn", mcp_name: "test_spawn", description: "计数工具",
      input_schema: { type: "object", properties: { name: { type: "string" } } },
      budget: "none", side_effect: true,
      handler: (_ctx: Json, args: Json) => {
        executions += 1;
        if (args["name"] === "boom") throw new Error("炸了");
        return { created: args["name"], executions };
      },
    } as Json);
    const bridge = new ToolBridgeService(store, { dataDir: dir, memory: () => null, registry });
    const credential = {
      credential_id: "c1", session_id: "s1", turn_id: "t1", harness: "claude-code",
      affiliation: { kind: "normal", team_id: null, mission_id: null, member_id: null, review_run_id: null },
      tools: ["test.spawn"], issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3600_000).toISOString(),
    } as Json;
    const first = await bridge.callTool(credential, "test.spawn", { name: "甲", call_id: "spawn-1" }, "mcp_stdio") as Json;
    const again = await bridge.callTool(credential, "test.spawn", { name: "甲", call_id: "spawn-1" }, "mcp_stdio") as Json;
    assert.equal(executions, 1, "同号同参重调不执行两遍");
    assert.deepEqual(again, first, "回的是第一次的结果");
    await assert.rejects(() => bridge.callTool(credential, "test.spawn", { name: "乙", call_id: "spawn-1" }, "mcp_stdio"), /call_id/);
    await assert.rejects(() => bridge.callTool(credential, "test.spawn", { name: "boom", call_id: "spawn-2" }, "mcp_stdio"));
    const afterBoom = executions;
    await assert.rejects(() => bridge.callTool(credential, "test.spawn", { name: "boom", call_id: "spawn-2" }, "mcp_stdio"));
    assert.equal(executions, afterBoom, "失败过的同号重调不自动重做");
    store.close?.();
  });
});

const contract = (o: Json = {}) => ({
  title: "严格使命", purpose: "测策略", objective: "整理完",
  metrics: [{ name: "完成篇数", baseline: "0", target: "10", unit: "篇" }],
  deadline: null, review_interval: null, scope: ["笔记"], non_goals: [],
  wake_policy: { mode: "agent_decides", min_cooldown_seconds: 60, interval_seconds: null, max_next_wake_days: 30, timezone: "Asia/Shanghai" },
  completion_policy: { on_target: "complete", on_behind: "replan", on_deadline: "report" },
  decision_authority: "strict_supervision", behavior_tendency: "faithful_executor", resource_strategy: "lean",
  stop_conditions: ["做完"], autonomous_decisions: [], must_ask_user: ["一切"],
  max_team_members: 4, allow_autonomous_rebind: false, fresh_eyes_every_cycles: null, ...o,
});
const plan = (o: Json = {}) => ({ schema_version: 1, summary: "本轮", assessment: { status: "on_track", progress_note: "", metric_updates: [] },
  tasks: [], decisions: [], budget_increase_request: null, memory_updates: [], next_wake_seconds: 60, complete: false, ...o });

describe("C2 策略进使命计划", () => {
  it("严格监督：建任务/写记忆/建成员都停收件箱，批一件只动一件，拒绝回流下一周期", async () => {
    const { app, api, adapter } = await boot();
    const created = await api("POST", "/api/v1/missions", { ...contract(), lead: { mode: "lead_chat", harness_id: "claude-code" }, budget: { hard_limit_tokens: 5_000_000, period: "weekly" } });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const missionId = created.json.mission.id as string;
    await api("POST", `/api/v1/missions/${missionId}/start`, {});
    adapter.plans.push(plan({
      summary: "严格监督下想干三件事",
      new_members: [{ key: "a", name: "整理员", brief: "整理" }],
      tasks: [{ key: "t1", title: "整理第一批", description: "两篇", priority: "medium", assignee_key: "a" }],
      memory_updates: [{ type: "project", title: "严格记忆", summary: "s", body_md: "正文", tags: [] }],
    }));
    await app.missionWorker.tick();
    const teamId = app.store.getMission(missionId)!.team_id!;
    assert.equal(app.store.listTeamTasks(teamId).length, 0, "任务没落库，停在收件箱");
    assert.equal(app.store.listTeamMembers(teamId).filter((m) => !m.removed_at).length, 1, "只有 lead，成员没建");
    const pending = app.teams.listApprovals(teamId).filter((x: Json) => x.status === "pending");
    const kinds = pending.map((x: Json) => x.kind).sort();
    assert.deepEqual(kinds, ["mission_memory", "mission_task", "spawn_member"], `三件都在收件箱：${kinds} mission=${JSON.stringify(app.store.getMission(missionId))} cycles=${JSON.stringify(app.store.listMissionCycles(missionId))} calls=${adapter.calls.length}`);
    // 只批任务那一件（走统一收件箱端点）
    const taskApproval = pending.find((x: Json) => x.kind === "mission_task")!;
    const item = (await api("GET", `/api/v1/approvals/${taskApproval.id}`)).json.item;
    const decided = await api("POST", `/api/v1/approvals/${taskApproval.id}/decide`, { decision: "allow_once", action_hash: item.action_hash, version: item.version });
    assert.equal(decided.status, 200, JSON.stringify(decided.json));
    assert.equal(app.store.listTeamTasks(teamId).length, 1, "批准的任务真建了");
    assert.equal(app.store.listTeamMembers(teamId).filter((m) => !m.removed_at).length, 1, "没批的成员还是没建——批哪件动哪件");
    // 拒绝记忆，下一周期 lead 看得见
    const memoryApproval = pending.find((x: Json) => x.kind === "mission_memory")!;
    const memoryItem = (await api("GET", `/api/v1/approvals/${memoryApproval.id}`)).json.item;
    await api("POST", `/api/v1/approvals/${memoryApproval.id}/decide`, { decision: "deny", action_hash: memoryItem.action_hash, version: memoryItem.version, reason: "先别写" });
    await api("POST", `/api/v1/missions/${missionId}/wake`, {});
    adapter.plans.push(plan({ summary: "第二周期" }));
    await app.missionWorker.tick();
    const planCalls = adapter.calls.filter((c) => c.text.includes("NEXUSCORE_LEAD_PLAN_V1"));
    assert.ok(planCalls.length >= 2, "第二周期真跑了");
    assert.match(planCalls.at(-1)!.text, /拒绝|被拒|rejected/, "拒绝记录回流给 lead");
    // 审计里查得到谁批了什么
    const audit = await api("GET", "/api/v1/security/audit?limit=200");
    assert.ok((audit.json.entries as Json[]).some((e) => String(e.action).includes("approval")), "统一审计含审批决定");
  });

  it("父子权限：只读 lead 建能写成员进审批，外部目录进审批，凭据目录直接拒，完全放行永远问", () => {
    const base = { allowedRoots: ["/home/u/project"] };
    assert.equal(evaluateChildPermission({ ...base, parentMode: "read_only", childMode: "workspace" }).action, "approval");
    assert.equal(evaluateChildPermission({ ...base, parentMode: "workspace", childMode: "workspace", childWorkspace: "/home/u/elsewhere" }).action, "approval");
    assert.equal(evaluateChildPermission({ ...base, parentMode: "workspace", childMode: "workspace", childWorkspace: "/home/u/.ssh" }).action, "deny");
    assert.equal(evaluateChildPermission({ ...base, parentMode: "bypassPermissions", childMode: "bypassPermissions" }).action, "approval");
    assert.equal(evaluateChildPermission({ ...base, parentMode: "workspace", childMode: "read_only", childWorkspace: "/home/u/project/sub" }).action, "allow");
  });

  it("覆盖项改变预设结果；硬规则压过一切（自批提权/绕预算/关审计/屏蔽停止）", () => {
    const cfg = { decision_authority: "strict_supervision", behavior_tendency: "faithful_executor", resource_strategy: "lean", overrides: {} } as Json;
    assert.equal(evaluatePolicy("m", cfg, { mission_id: "m", action: "task_create", actor: "agent" } as Json).decision, "requires_approval");
    const overridden = { ...cfg, overrides: { task_create: "allow", memory_write: "deny" } };
    assert.equal(evaluatePolicy("m", overridden, { mission_id: "m", action: "task_create", actor: "agent" } as Json).decision, "allow", "覆盖项真改变预设");
    assert.equal(evaluatePolicy("m", overridden, { mission_id: "m", action: "memory_write", actor: "agent" } as Json).decision, "deny");
    const free = { ...cfg, decision_authority: "free_evolution" };
    for (const context of [{ self_approved: true }, { bypass_budget: true }, { disable_audit: true }, { block_stop: true }, { bypass_parent_scope: true }, { modify_control_plane: true }]) {
      const action = "self_approved" in context ? "budget_increase_request" : "task_create";
      assert.equal(evaluatePolicy("m", free, { mission_id: "m", action, actor: "agent", context } as Json).decision, "deny", JSON.stringify(context));
    }
  });

  it("使命暂停真取消 lead 在跑轮次，不是只改数据库", async () => {
    const { app, api, adapter } = await boot();
    const created = await api("POST", "/api/v1/missions", { ...contract({ decision_authority: "autonomous_operation" }), lead: { mode: "lead_chat", harness_id: "claude-code" }, budget: { hard_limit_tokens: 5_000_000, period: "weekly" } });
    const missionId = created.json.mission.id as string;
    const leadSessionId = created.json.mission.lead_session_id as string;
    await api("POST", `/api/v1/missions/${missionId}/start`, {});
    adapter.hangNext = true;
    assert.equal((await api("POST", `/api/v1/sessions/${leadSessionId}/messages`, { text: "长活" })).status, 202);
    await waitFor(() => adapter.calls.length >= 1, "lead 轮次开跑");
    const paused = await api("POST", `/api/v1/missions/${missionId}/pause`, {});
    assert.ok(paused.status < 300, JSON.stringify(paused.json));
    assert.ok(adapter.cancelled >= 1, "暂停真取消了在跑轮次");
    assert.equal(app.store.getMission(missionId)?.status, "paused");
  });
});

describe("C5 秘密脱敏与发送拦截", () => {
  const FAKE = "sk-ant-FAKEFAKEFAKE1234567890abcdef";
  it("成员读了假 .env：事件库、事件流、数据目录全搜不到假 Key；深层凭据文件有提醒", async () => {
    const { app, api, adapter, dir } = await boot();
    const workspace = mkdtempSync(join(tmpdir(), "nxc-ws-")); dirs.push(workspace);
    mkdirSync(join(workspace, "a", "b", "c"), { recursive: true });
    writeFileSync(join(workspace, "a", "b", "c", ".env"), `ANTHROPIC_API_KEY=${FAKE}\n`);
    const created = await api("POST", "/api/v1/sessions", { harness: "claude-code", title: "读 env", workspace_path: workspace });
    const sessionId = created.json.session.id as string;
    adapter.replyText = `我读到了 .env，里面是 ANTHROPIC_API_KEY=${FAKE}，还有 Bearer ${FAKE}`;
    assert.equal((await api("POST", `/api/v1/sessions/${sessionId}/messages`, { text: "看看配置" })).status, 202);
    await waitFor(() => {
      const rows = app.store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND type = 'turn.completed'").get(sessionId) as Json;
      return rows.n > 0;
    }, "轮次完成");
    const events = await api("GET", `/api/v1/events?session_id=${sessionId}&limit=500`);
    assert.ok(!JSON.stringify(events.json).includes(FAKE), "事件流里没有假 Key");
    assert.match(JSON.stringify(events.json), /SECRET_SCAN|\.env/, "深层 .env 有醒目提醒（深度 3 也扫到）");
    // 数据目录全量搜索：事件库、记忆 job、备份源都在里面
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]);
    for (const file of walk(dir)) {
      if (statSync(file).size > 64 * 1024 * 1024) continue;
      assert.ok(!readFileSync(file).includes(FAKE), `数据目录 ${file} 里躺着假 Key`);
    }
  });

  it("用户消息带疑似秘密先拦 409：只放一次、记住误报、移出名单后再拦", async () => {
    const { api } = await boot();
    const created = await api("POST", "/api/v1/sessions", { harness: "claude-code", title: "扫描" });
    const sessionId = created.json.session.id as string;
    const blocked = await api("POST", `/api/v1/sessions/${sessionId}/messages`, { text: `帮我看看这个 ${FAKE} 能不能用` });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    const findings = blocked.json.error?.details?.findings ?? blocked.json.details?.findings;
    assert.ok(Array.isArray(findings) && findings.length > 0, "409 带指纹不带原文");
    assert.ok(!JSON.stringify(blocked.json).includes(FAKE), "报错里不回显秘密");
    const fingerprints = (findings as Json[]).map((f) => f.fingerprint as string);
    const once = await api("POST", `/api/v1/sessions/${sessionId}/messages`, { text: `帮我看看这个 ${FAKE} 能不能用`, secret_scan: { allow_fingerprints: fingerprints } });
    assert.equal(once.status, 202, JSON.stringify(once.json));
    await sleep(300);
    assert.equal((await api("POST", `/api/v1/sessions/${sessionId}/messages`, { text: `再发 ${FAKE}` })).status, 409, "只放一次，下次还拦");
    const remembered = await api("POST", `/api/v1/sessions/${sessionId}/messages`, { text: `这是文档示例 ${FAKE}`, secret_scan: { allow_fingerprints: fingerprints, remember: true } });
    assert.equal(remembered.status, 202);
    await sleep(300);
    assert.equal((await api("POST", `/api/v1/sessions/${sessionId}/messages`, { text: `示例 ${FAKE} 又来了` })).status, 202, "记住的误报不再拦");
    const list = await api("GET", "/api/v1/security/secret-scan/allowlist");
    assert.ok((list.json.entries as Json[]).length > 0);
    assert.ok(!JSON.stringify(list.json).includes(FAKE), "名单里只有指纹");
    for (const entry of list.json.entries as Json[]) await api("DELETE", `/api/v1/security/secret-scan/allowlist/${entry.fingerprint}`);
    await sleep(300);
    assert.equal((await api("POST", `/api/v1/sessions/${sessionId}/messages`, { text: `移出名单后 ${FAKE}` })).status, 409);
  });

  it("主人令牌不在 server.json：独立 0600 文件、目录 0700、正常关机删除", async () => {
    const { app, dir } = await boot();
    const serverJson = readFileSync(join(dir, "runtime", "server.json"), "utf8");
    assert.ok(!serverJson.includes(TOKEN), "server.json 里没有令牌本体");
    const parsed = JSON.parse(serverJson) as Json;
    assert.equal(readFileSync(join(dir, "runtime", parsed.token_file), "utf8").trim(), TOKEN);
    if (process.platform !== "win32") {
      assert.equal(statSync(join(dir, "runtime", parsed.token_file)).mode & 0o777, 0o600);
      assert.equal(statSync(join(dir, "runtime")).mode & 0o777, 0o700);
    }
    await app.close();
    apps.splice(apps.indexOf(app), 1);
    assert.equal(existsSync(join(dir, "runtime", parsed.token_file)), false, "正常关机删令牌");
  });
});

describe("C11 盲审小修", () => {
  it("审查空工作区在系统临时目录、cwd 不泄数据路径；干净 profile 如实 unverified", async () => {
    const { app, api, dir } = await boot();
    const created = await api("POST", "/api/v1/missions", { ...contract({ decision_authority: "autonomous_operation" }), lead: { mode: "lead_chat", harness_id: "claude-code" }, budget: { hard_limit_tokens: 5_000_000, period: "weekly" } });
    const missionId = created.json.mission.id as string;
    const run = await api("POST", `/api/v1/missions/${missionId}/fresh-eyes/run`, { harness_id: "claude-code" });
    assert.equal(run.status, 201, JSON.stringify(run.json));
    const isolation = run.json.review_run.isolation;
    assert.equal(isolation.checks.find((c: Json) => c.id === "clean_profile")?.status, "unverified", "共用受管 home 不假装干净 profile");
    assert.equal(isolation.checks.find((c: Json) => c.id === "file_view")?.status, "unverified");
    const reviewer = app.store.getSession(run.json.review_run.reviewer_session_id)!;
    assert.ok(reviewer.workspace_path, "审查员有空工作区");
    assert.ok(!reviewer.workspace_path!.startsWith(dir), `工作区不在数据目录下：${reviewer.workspace_path}`);
    assert.ok(reviewer.workspace_path!.startsWith(tmpdir()), "在系统临时目录");
    assert.deepEqual(readdirSync(reviewer.workspace_path!), [], "真的是空的");
  });
});
