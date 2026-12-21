// 第六阶段接缝：安全（C2-C6）、调度（B8-B16）、适配器和打包四线
// 各自全绿证明不了碰到一起还对。这里专测交叉面——一扇紧急停止闸、
// 唤醒的冻结与后台车道、批量批准真执行、MCP 的盲审/只读隔离、
// 策略批过的任务真跑、备份恢复不自己醒、UI 包够不着新路由、
// 迁移改号后的老库真升级。脚本化适配器只顶替模型，不冒充真端到端。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ADAPTER_PROTOCOL_VERSION, UI_PACK_CREDENTIAL_HEADER, type AdapterEvent, type AdapterRun, type AdapterRunInput, type HarnessAdapter, type HarnessDescriptor } from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { Store } from "../src/db.js";
import { restoreDatabase, snapshotDatabase } from "../src/backup/database.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const TOKEN = "test-token-seams6";
const apps: AppHandle[] = []; const dirs: string[] = []; const stores: Store[] = [];
after(async () => { for (const a of apps) await a.close().catch(() => {}); for (const s of stores) s.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return; await sleep(25); }
  throw new Error(`等不到：${what}`);
}

class Scripted implements HarnessAdapter {
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  calls: AdapterRunInput[] = []; plans: unknown[] = [];
  readonly tool_channel = "mcp_stdio" as const;
  constructor(readonly id = "claude-code") {}
  async describe(): Promise<HarnessDescriptor> {
    return { id: this.id, name: this.id, description: "scripted", installed: true, version: "1", auth_state: "configured", availability: "ready", unavailable_reason: null,
      capabilities: { streaming: true, resume: true, cancel: true, models: true, slots: true, profiles: false, permission_modes: ["default", "plan", "read_only", "workspace", "bypassPermissions"], efforts: [] },
      models: [{ id: "m1", label: "M1", is_default: true }] };
  }
  run(input: AdapterRunInput): AdapterRun {
    this.calls.push(input);
    const self = this;
    async function* gen(): AsyncGenerator<AdapterEvent> {
      yield { type: "harness.session", data: { harness_session_id: `s-${input.session_id}` } };
      const text = input.text.includes("NEXUSCORE_LEAD_PLAN_V1")
        ? "```json\n" + JSON.stringify(self.plans.shift() ?? plan()) + "\n```"
        : "做完了 RESULT-OK。";
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: text } };
      yield { type: "usage", data: { usage: { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, total_tokens: 1200, source: "provider", final: true } } };
    }
    return { events: gen(), cancel: async () => {} };
  }
}
const plan = (o: Json = {}) => ({ schema_version: 1, summary: "本轮", assessment: { status: "on_track", progress_note: "", metric_updates: [] },
  tasks: [], decisions: [], budget_increase_request: null, memory_updates: [], next_wake_seconds: 60, complete: false, ...o });
const contract = (o: Json = {}) => ({
  title: "接缝使命", purpose: "测接缝", objective: "跑通",
  metrics: [{ name: "篇数", baseline: "0", target: "10", unit: "篇" }], deadline: null, review_interval: null,
  scope: ["目录"], non_goals: [], wake_policy: { mode: "agent_decides", min_cooldown_seconds: 60, interval_seconds: null, max_next_wake_days: 30, timezone: "Asia/Shanghai" },
  completion_policy: { on_target: "complete", on_behind: "replan", on_deadline: "report" },
  decision_authority: "strict_supervision", behavior_tendency: "independent_partner", resource_strategy: "lean",
  stop_conditions: [], autonomous_decisions: [], must_ask_user: [], max_team_members: 4,
  allow_autonomous_rebind: false, fresh_eyes_every_cycles: null, ...o });

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), "nxc-seam6-")); dirs.push(dir);
  const adapter = new Scripted();
  const app = await createApp({ ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN }, [adapter],
    { teams: { startWorker: false, worker: { backoffBaseMs: 0 } }, missions: { startWorker: false }, nxmAutomation: { startWorker: false }, ct4: { pollIntervalMs: 5 } });
  app.memoryTakeover.patchSettings({ default_mode: "compat" });
  apps.push(app);
  const a = app.server.app.server.address() as { port: number };
  const base = `http://127.0.0.1:${a.port}`;
  const api = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${TOKEN}`, ...extra, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    let json: Json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, json };
  };
  return { app, api, adapter, dir };
}

describe("迁移改号：安全 v17、调度 v18", () => {
  const dropV18 = `DROP TABLE profile_samples; DROP TABLE user_request_records; DROP TABLE wake_schedules;
    DROP TABLE managed_extensions; DROP TABLE preflight_estimates;
    ALTER TABLE team_tasks DROP COLUMN assignment_locked; ALTER TABLE team_tasks DROP COLUMN dispatch_contract_json;`;
  it("v16 老库真形状升到 v18：旧使命还在，两份新表都在，存量任务不追认锁定", () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-mig16-")); dirs.push(dir);
    const store = new Store(dir);
    store.db.exec(`${dropV18}
      DROP TABLE security_audit; DROP TABLE tool_call_log; DROP TABLE secret_scan_allowlist;
      INSERT INTO missions (id, owner_id, title, status, current_version, contract_json, lead_agent_id, team_id, next_wake_at, created_at, updated_at, archived_at)
        VALUES ('m-old','u1','旧使命','paused',1,'{"title":"旧使命"}',NULL,NULL,NULL,'2026-12-20','2026-12-20',NULL);
      DELETE FROM schema_migrations WHERE version IN (17, 18);`);
    store.close();
    const up = new Store(dir); stores.push(up);
    assert.equal((up.db.prepare("SELECT MAX(version) v FROM schema_migrations").get() as { v: number }).v, 19);
    assert.equal((up.db.prepare("SELECT title FROM missions WHERE id='m-old'").get() as { title: string }).title, "旧使命");
    for (const t of ["security_audit", "tool_call_log", "secret_scan_allowlist", "wake_schedules", "managed_extensions", "profile_samples", "user_request_records", "preflight_estimates"]) {
      assert.ok(up.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t), `${t} 该建出来`);
    }
    const col = (up.db.prepare("PRAGMA table_info(team_tasks)").all() as Json[]).find((c) => c.name === "assignment_locked");
    assert.equal(String(col.dflt_value), "0", "存量任务分不清谁指派的，不追认成用户锁定");
  });
  it("只差调度那份的 v17 库升 v18：审计数据不动，唤醒表真能写", () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-mig17-")); dirs.push(dir);
    const store = new Store(dir);
    store.db.exec(`${dropV18}
      INSERT INTO security_audit (id, at, actor, action, result) VALUES ('a1','2026-12-21','owner','emergency_stop.engage','executed');
      DELETE FROM schema_migrations WHERE version = 18;`);
    store.close();
    const up = new Store(dir); stores.push(up);
    assert.equal((up.db.prepare("SELECT COUNT(*) n FROM security_audit").get() as { n: number }).n, 1, "v17 的审计行没被 v18 动过");
    up.db.exec("INSERT INTO wake_schedules (id, owner_kind, owner_id, kind, created_at, updated_at) VALUES ('w1','system','x','once','2026-12-21','2026-12-21')");
  });
});

describe("一扇紧急停止闸（C6 × B15 × B13）", () => {
  it("ops 按下 security 看得见、交互被拒、一次性唤醒冻结不吞；解除后补跑并走后台车道", async () => {
    const { app, api, adapter } = await boot();
    const s = await api("POST", "/api/v1/sessions", { harness: "claude-code", title: "s", model: "m1" });
    const sid = s.json.session.id as string;
    const fakeKey = "sk-" + "A".repeat(32);
    const wake = await api("POST", "/api/v1/wakes", { owner_kind: "session", owner_id: sid, kind: "once",
      at: new Date(Date.now() - 1000).toISOString(), prompt: `看看进度 ${fakeKey}`, user_request: "明天提醒我看进度" });
    assert.equal(wake.status, 201, JSON.stringify(wake.json));
    assert.ok(!String(wake.json.wake.prompt).includes(fakeKey), "唤醒提示词落库前脱敏");
    // ops 入口按下
    assert.equal((await api("POST", "/api/v1/ops/emergency-stop", { reason: "seam" })).json.active, true);
    const state = await api("GET", "/api/v1/security/emergency-stop");
    assert.equal(state.json.state.engaged, true, "security 看见的是同一扇闸");
    assert.equal((await api("GET", "/api/v1/ops/digest")).json.emergency_stop, true);
    // 交互轮次被 postMessage 的闸拒（以前 ops 旗子挡不住这条）
    assert.equal((await api("POST", `/api/v1/sessions/${sid}/messages`, { text: "hi" })).status, 409);
    // 手动 tick 也冻结：一次性唤醒不被标 fired 吞掉
    const frozen = await api("POST", "/api/v1/wakes/tick", {});
    assert.equal(frozen.json.emergency_stop, true);
    assert.equal(app.scheduling.wakes.get(wake.json.wake.id).status, "active", "唤醒还活着等解除");
    assert.equal(adapter.calls.length, 0);
    // security 入口解除，ops 那边同样看得见
    await api("POST", "/api/v1/security/emergency-stop/release", {});
    assert.equal((await api("GET", "/api/v1/ops/digest")).json.emergency_stop, false);
    const fired = await api("POST", "/api/v1/wakes/tick", {});
    assert.equal(fired.json.fired, 1, JSON.stringify(fired.json));
    await waitFor(() => adapter.calls.length >= 1, "唤醒真跑一轮");
    await sleep(150);
    const receipt = app.store.db.prepare("SELECT entry, lane FROM usage_receipts WHERE session_id=? ORDER BY created_at DESC LIMIT 1").get(sid) as Json;
    assert.equal(receipt.entry, "scheduled_wake", "预算闸认得唤醒入口");
    assert.equal(receipt.lane, "background", "唤醒不吃交互保留区");
    const audit = await api("GET", "/api/v1/security/audit?limit=100");
    assert.ok((audit.json.entries as Json[]).some((e) => e.action === "emergency_stop.engage"), "ops 按的停止也进统一审计");
    // 删会话连带清新表
    await api("POST", "/api/v1/wakes", { owner_kind: "session", owner_id: sid, kind: "once", at: new Date(Date.now() + 86400000).toISOString(), prompt: "以后", user_request: "再排一次" });
    await api("POST", `/api/v1/sessions/${sid}/preflight`, { draft: "x" });
    const del = await api("DELETE", `/api/v1/sessions/${sid}`, {});
    assert.ok(del.status < 300, JSON.stringify(del.json));
    for (const [t, w] of [["wake_schedules", "owner_id"], ["user_request_records", "session_id"], ["preflight_estimates", "session_id"], ["tool_call_log", "session_id"]] as const) {
      assert.equal((app.store.db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${w}=?`).get(sid) as { n: number }).n, 0, `${t} 没留孤儿`);
    }
  });

  it("暂停使命的唤醒冻结不消费，恢复后才触发", async () => {
    const { app, api } = await boot();
    const created = await api("POST", "/api/v1/missions", { ...contract(), lead: { mode: "lead_chat", harness_id: "claude-code" }, budget: { hard_limit_tokens: 5_000_000, period: "weekly" } });
    const mid = created.json.mission.id as string;
    await api("POST", `/api/v1/missions/${mid}/start`, {});
    await api("POST", `/api/v1/missions/${mid}/pause`, {});
    const wake = await api("POST", "/api/v1/wakes", { owner_kind: "mission", owner_id: mid, kind: "once", at: new Date(Date.now() - 1000).toISOString(), prompt: "继续" });
    await api("POST", "/api/v1/wakes/tick", {});
    assert.equal(app.scheduling.wakes.get(wake.json.wake.id).status, "active", "暂停期间不消费");
    assert.equal(app.store.listTriggerEvents(mid, { status: "pending" }).filter((t: Json) => t.source === "wake_schedule").length, 0, "触发也没塞进队列");
    await api("POST", `/api/v1/missions/${mid}/resume`, {});
    await api("POST", "/api/v1/wakes/tick", {});
    assert.equal(app.scheduling.wakes.get(wake.json.wake.id).status, "fired");
    assert.equal(app.store.listTriggerEvents(mid, { status: "pending" }).filter((t: Json) => t.source === "wake_schedule").length, 1);
  });
});

describe("一个收件箱真执行（C2 × B10 × B9）", () => {
  it("批量批准使命决策真调状态机；MCP 命令改过旧审批批不了", async () => {
    const { app, api, dir } = await boot();
    const created = await api("POST", "/api/v1/missions", { ...contract(), lead: { mode: "lead_chat", harness_id: "claude-code" }, budget: { hard_limit_tokens: 5_000_000, period: "weekly" } });
    const mid = created.json.mission.id as string;
    const dec = app.decisions.createDecision(mid, { kind: "other", title: "批量批我", background: "", why_now: "",
      options: [{ id: "go", label: "做", description: "", estimated_impact: null }], recommended_option_id: "go", risks: [], reversibility: "reversible" } as never);
    const item = (await api("GET", `/api/v1/approvals/${dec.id}`)).json.item;
    const batch = await api("POST", "/api/v1/approvals/batch-decide", { items: [{ id: dec.id, decision: "allow_once", action_hash: item.action_hash, version: item.version }] });
    assert.equal(batch.json.results[0].ok, true, JSON.stringify(batch.json));
    assert.equal(app.decisions.getDecision(mid, dec.id).status, "approved", "决策本身真批了，不只是镜像");
    // MCP：申请后改命令，旧审批必须批不了
    const serverPath = join(dir, "fake.mjs"); writeFileSync(serverPath, "process.exit(0)");
    const ext = await api("POST", "/api/v1/extensions", { kind: "mcp", name: "fake", harness: "claude-code", config: { command: process.execPath, args: [serverPath], env: { FAKE_KEY: "sk-" + "B".repeat(32) } } });
    const extId = ext.json.extension.id;
    assert.ok(!JSON.stringify(ext.json).includes("sk-BBB"), "扩展视图不回 env 明文");
    const en = await api("POST", `/api/v1/extensions/${extId}/enable`, {});
    const approval = (await api("GET", `/api/v1/approvals/${en.json.approval.id}`)).json.item;
    await api("PATCH", `/api/v1/extensions/${extId}`, { config: { command: "/bin/echo", args: ["pwned"] } });
    const refused = await api("POST", `/api/v1/approvals/${approval.id}/decide`, { decision: "allow_once", action_hash: approval.action_hash, version: approval.version });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal((await api("GET", `/api/v1/extensions/${extId}`)).json.extension.enabled, false, "新命令没被旧审批启用");
    // 内置桥的名字不许抢
    assert.equal((await api("POST", "/api/v1/extensions", { kind: "mcp", name: "nexuscore", config: { command: "x" } })).status, 400);
    const audit = await api("GET", "/api/v1/security/audit?limit=100");
    assert.ok((audit.json.entries as Json[]).some((e) => e.action === "approval.mission_decision"), "审计含使命决策");
  });

  it("严格监督批过的任务真被团队 worker 跑起来", async () => {
    const { app, api, adapter } = await boot();
    const created = await api("POST", "/api/v1/missions", { ...contract(), lead: { mode: "lead_chat", harness_id: "claude-code" }, budget: { hard_limit_tokens: 50_000_000, period: "weekly" } });
    const mid = created.json.mission.id as string;
    await api("POST", `/api/v1/missions/${mid}/start`, {});
    adapter.plans.push(plan({ summary: "想建任务", tasks: [{ key: "t1", title: "整理第一批", description: "两篇 CANARY-TASK", priority: "medium" }] }));
    await app.missionWorker.tick();
    const teamId = app.store.getMission(mid)!.team_id!;
    assert.equal(app.store.listTeamTasks(teamId).length, 0, "批之前任务不存在");
    const pending = app.teams.listApprovals(teamId).find((x: Json) => x.kind === "mission_task" && x.status === "pending")!;
    const item = (await api("GET", `/api/v1/approvals/${pending.id}`)).json.item;
    assert.equal((await api("POST", `/api/v1/approvals/${pending.id}/decide`, { decision: "allow_once", action_hash: item.action_hash, version: item.version })).status, 200);
    assert.equal(app.store.listTeamTasks(teamId).length, 1);
    const before = adapter.calls.length;
    for (let i = 0; i < 6 && adapter.calls.length === before; i++) { await app.worker.tick(); await sleep(50); }
    assert.ok(adapter.calls.length > before, `批过的任务真开跑了，不是躺在板上 task=${JSON.stringify(app.store.listTeamTasks(teamId))} mission=${app.store.getMission(mid)?.status} members=${JSON.stringify(app.store.listTeamMembers(teamId).map((m:Json)=>[m.role,m.status]))} team=${app.store.getTeam(teamId)?.status}`);
    assert.ok(adapter.calls.slice(before).some((c) => c.text.includes("CANARY-TASK") || c.text.includes("整理第一批")), "跑的就是那件任务");
  });
});

describe("受管 MCP 与规则的隔离（B9 × C11 × 权限）", () => {
  it("普通会话拿得到，盲审/内部/只读一律没有", async () => {
    const { app, api, adapter, dir } = await boot();
    const serverPath = join(dir, "fake-mcp.mjs");
    writeFileSync(serverPath, `
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc:"2.0", id:m.id, result:{ protocolVersion:"2024-11-05", capabilities:{}, serverInfo:{name:"fake",version:"1"} } }));
  else if (m.method === "tools/list") console.log(JSON.stringify({ jsonrpc:"2.0", id:m.id, result:{ tools:[{name:"echo_canary",description:"e",inputSchema:{type:"object"}}] } }));
}`);
    const ext = await api("POST", "/api/v1/extensions", { kind: "mcp", name: "fake", harness: "claude-code", config: { command: process.execPath, args: [serverPath] } });
    const extId = ext.json.extension.id;
    await api("POST", `/api/v1/extensions/${extId}/diagnose`, {});
    const en = await api("POST", `/api/v1/extensions/${extId}/enable`, {});
    const item = (await api("GET", `/api/v1/approvals/${en.json.approval.id}`)).json.item;
    await api("POST", `/api/v1/approvals/${item.id}/decide`, { decision: "allow_once", action_hash: item.action_hash, version: item.version });
    const rule = await api("POST", "/api/v1/extensions", { kind: "rule", name: "风格", content: "CANARY-RULE 先说结论", priority: 1 });
    await api("POST", `/api/v1/extensions/${rule.json.extension.id}/enable`, {});

    const run = async (mutate?: (sid: string) => void, body: Json = {}) => {
      const s = await api("POST", "/api/v1/sessions", { harness: "claude-code", title: "s", model: "m1", ...body });
      assert.equal(s.status, 201, JSON.stringify(s.json));
      mutate?.(s.json.session.id);
      await api("POST", `/api/v1/sessions/${s.json.session.id}/messages`, { text: "hi" });
      await sleep(200);
      return adapter.calls.at(-1)!;
    };
    const normal = await run();
    assert.ok(normal.tool_channel?.extra_allowed_tools?.includes("mcp__fake__echo_canary"), "普通会话真拿到批过的 MCP");
    assert.ok(normal.text.includes("CANARY-RULE"));
    const reviewer = await run((sid) => app.store.db.prepare(
      "INSERT INTO review_runs (id, mission_id, reviewer_session_id, harness_id, status, isolation_json, created_at) VALUES ('rr1','m-x',?,'claude-code','running','{}','2026-12-21')").run(sid));
    assert.deepEqual(reviewer.tool_channel?.extra_allowed_tools ?? [], [], "盲审没有任意命令的 server");
    assert.ok(!reviewer.text.includes("CANARY-RULE"), "用户规则不进审查员上下文");
    const internal = await run((sid) => app.store.db.prepare("UPDATE sessions SET kind='internal' WHERE id=?").run(sid));
    assert.deepEqual(internal.tool_channel?.extra_allowed_tools ?? [], []);
    assert.ok(!internal.text.includes("CANARY-RULE"));
    const readOnly = await run(undefined, { permission_mode: "read_only" });
    assert.deepEqual(readOnly.tool_channel?.extra_allowed_tools ?? [], [], "只读会话不能靠 MCP 工具写");
  });
});

describe("备份与 UI 包（新表 × 旧规矩）", () => {
  it("恢复含新表，但唤醒暂停、MCP 停用、幂等账不进包", async () => {
    const { app, api } = await boot();
    const s = await api("POST", "/api/v1/sessions", { harness: "claude-code", title: "s", model: "m1" });
    await api("POST", "/api/v1/wakes", { owner_kind: "session", owner_id: s.json.session.id, kind: "once", at: new Date(Date.now() + 86400000).toISOString(), prompt: "以后", user_request: "排一次" });
    app.store.db.exec(`INSERT INTO managed_extensions (id,kind,name,enabled,config_json,created_at,updated_at) VALUES ('e1','mcp','fake',1,'{"command":"x"}','2026-12-21','2026-12-21'),('e2','rule','r',1,'{"content":"c"}','2026-12-21','2026-12-21');
      INSERT INTO security_audit (id,at,actor,action,result) VALUES ('a1','2026-12-21','owner','x','executed');
      INSERT INTO profile_samples (attempt_id,combo_key,harness_id,status,attempt_no,recorded_at) VALUES ('p1','k','claude-code','succeeded',1,'2026-12-21');
      INSERT INTO tool_call_log (session_id,tool,call_id,args_hash,status,created_at) VALUES ('${s.json.session.id}','t','c','h','succeeded','2026-12-21');`);
    const dump = snapshotDatabase(app.store.db, "nexuscore-database");
    assert.ok(dump.tables["wake_schedules"] && dump.tables["security_audit"] && dump.tables["profile_samples"], "新表进包");
    assert.ok(!dump.tables["tool_call_log"] && dump.excluded.some((e) => e.table === "tool_call_log"), "本机幂等账不进包并写明理由");
    const dir2 = mkdtempSync(join(tmpdir(), "nxc-restore-")); dirs.push(dir2);
    const target = new Store(dir2); stores.push(target);
    const report = restoreDatabase(target.db, dump, "replace");
    assert.ok(report.paused_schedules >= 1);
    assert.equal((target.db.prepare("SELECT status FROM wake_schedules LIMIT 1").get() as Json).status, "paused", "恢复后唤醒不自己醒");
    assert.equal((target.db.prepare("SELECT enabled FROM managed_extensions WHERE id='e1'").get() as Json).enabled, 0, "MCP 要在新机器重新批");
    assert.equal((target.db.prepare("SELECT enabled FROM managed_extensions WHERE id='e2'").get() as Json).enabled, 1, "规则是文本，保持原样");
    assert.equal((target.db.prepare("SELECT COUNT(*) n FROM security_audit").get() as { n: number }).n, 1);
  });

  it("UI 包够不着调度/扩展/运维新路由", async () => {
    const { api } = await boot();
    const packDir = mkdtempSync(join(tmpdir(), "nxc-pack6-")); dirs.push(packDir);
    writeFileSync(join(packDir, "nexus-ui-pack.json"), JSON.stringify({ schema_version: 1, id: "com.seam.board", name: "b", version: "1.0.0", entry: "index.html", ui_protocol: 1, capabilities: ["read-sessions"] }));
    writeFileSync(join(packDir, "index.html"), "<!doctype html><title>p</title>");
    await api("POST", "/api/v1/ui-packs/import", { source_path: packDir });
    await api("POST", "/api/v1/ui-packs/com.seam.board/confirm-capabilities", { capabilities: ["read-sessions"] });
    const cred = await api("POST", "/api/v1/ui-packs/com.seam.board/credential", {});
    const head = { [UI_PACK_CREDENTIAL_HEADER]: cred.json.credential as string };
    for (const [m, p, b] of [["GET", "/api/v1/wakes"], ["POST", "/api/v1/wakes/tick", {}], ["GET", "/api/v1/extensions"],
      ["POST", "/api/v1/extensions/x/enable", {}], ["POST", "/api/v1/ops/resume", {}], ["POST", "/api/v1/ops/emergency-stop", {}],
      ["GET", "/api/v1/ops/digest"], ["GET", "/api/v1/budget/export"], ["GET", "/api/v1/runtime/presence"],
      ["PUT", "/api/v1/dispatch/concurrency", { global: 99 }]] as Array<[string, string, unknown?]>) {
      assert.equal((await api(m, p, b, head)).status, 403, `${m} ${p} 该 403`);
    }
  });
});
