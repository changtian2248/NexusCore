/**
 * C2 系统执行策略闸 + B1 使命覆盖项 + D11 诊断 + D9 事件重放。
 *
 * 闸守服务层执行点：这些测试一半走 REST（用户真入口），一半直调
 * 服务方法（证明将来任何入口走服务就过闸，不靠路由记着检查）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { WebSocket } from "ws";
import { api, boot, type TestApp } from "./support.js";

describe("C2 执行策略", () => {
  let app: TestApp;
  before(async () => { app = await boot(); });
  after(async () => { await app.close(); });

  it("默认全允许但留痕；关掉安装后 REST 和服务层都过不去", async () => {
    const initial = await api(app, "GET", "/api/v1/security/execution-policy");
    assert.equal((initial.json as { policy: { actions: Record<string, string> } }).policy.actions["tool_install"], "allow");

    await api(app, "PUT", "/api/v1/security/execution-policy", { body: { actions: { tool_install: "deny" } } });
    const refused = await api(app, "POST", "/api/v1/install/jobs", { body: { harness: "mcode", version: "0.8.9" } });
    assert.equal(refused.status, 403);
    assert.equal((refused.json as { error: { code: string } }).error.code, "NXC-POLICY-DENIED");
    assert.match(JSON.stringify(refused.json), /执行策略/);

    // 直调服务也一样：闸不在路由层。
    await assert.rejects(() => app.install!.createJob({ harness: "mcode", version: "0.8.9", confirm: true }), /执行策略/);

    const audit = app.store.db.prepare("SELECT result, actor FROM security_audit WHERE action='policy.tool_install'").all() as unknown as { result: string }[];
    assert.ok(audit.length >= 2 && audit.every((a) => a.result === "denied"));
    await api(app, "PUT", "/api/v1/security/execution-policy", { body: { actions: { tool_install: "allow" } } });
  });

  it("confirm 档：没确认 409 说清怎么确认；自动路径没法替用户确认", async () => {
    await api(app, "PUT", "/api/v1/security/execution-policy", { body: { actions: { external_config_write: "confirm" } } });
    const { gateExecution } = await import("../src/security/execution-policy.js");
    assert.throws(
      () => gateExecution(app.store, { action: "external_config_write", actor: "system", detail: { operation: "apply_managed_config" } }),
      (e: unknown) => /自动路径/.test((e as { hint?: string }).hint ?? ""),
    );
    assert.throws(() => gateExecution(app.store, { action: "external_config_write", actor: "owner" }), /--confirm|确认/);
    gateExecution(app.store, { action: "external_config_write", actor: "owner", confirmed: true });
    await api(app, "PUT", "/api/v1/security/execution-policy", { body: { actions: { external_config_write: "allow" } } });
  });

  it("备份恢复和扩展启用同样过闸；MCP 的确认就是收件箱，不叠第二套", async () => {
    await api(app, "PUT", "/api/v1/security/execution-policy", { body: { actions: { backup_restore: "deny", extension_enable: "deny" } } });
    await assert.rejects(() => app.backup!.createRestoreJob("whatever", { confirm: true }), /执行策略/);
    const created = await api(app, "POST", "/api/v1/extensions", { body: { kind: "mcp", name: "x", config: { command: "node", args: ["s.mjs"] } } });
    const id = (created.json as { extension: { id: string } }).extension.id;
    const enable = await api(app, "POST", `/api/v1/extensions/${id}/enable`, { body: {} });
    assert.equal(enable.status, 403, "deny 在进收件箱之前就挡住");
    await api(app, "PUT", "/api/v1/security/execution-policy", { body: { actions: { backup_restore: "allow", extension_enable: "confirm" } } });
    const inbox = await api(app, "POST", `/api/v1/extensions/${id}/enable`, { body: {} });
    assert.equal(inbox.status, 200, "MCP confirm 档不重复要确认，收件箱就是确认");
    assert.ok((inbox.json as { approval: unknown }).approval);
    await api(app, "PUT", "/api/v1/security/execution-policy", { body: { actions: { extension_enable: "allow" } } });
  });

  it("不合法的策略值拒绝保存", async () => {
    const bad = await api(app, "PUT", "/api/v1/security/execution-policy", { body: { actions: { tool_install: "sometimes" } } });
    assert.equal(bad.status, 400);
  });
});

describe("B1 使命策略覆盖项", () => {
  let app: TestApp;
  before(async () => { app = await boot(); });
  after(async () => { await app.close(); });

  it("逐动作细调真生效，永远审批的设不了 allow，null 回预设", async () => {
    const created = await api(app, "POST", "/api/v1/missions", { body: {
      title: "策略测试", purpose: "p", objective: "o", deadline: null, review_interval: null,
      completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
      decision_authority: "strict_supervision", behavior_tendency: "faithful_executor", resource_strategy: "lean",
    } });
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.json).slice(0, 400));
    const mission = (created.json as { mission?: { id: string }; id?: string }).mission ?? (created.json as { id: string });
    const id = mission.id;

    const set = await api(app, "PUT", `/api/v1/missions/${id}/policy/overrides`, { body: { overrides: { memory_write: "deny" } } });
    assert.equal(set.status, 200, JSON.stringify(set.json).slice(0, 300));
    const verdict = await api(app, "POST", `/api/v1/missions/${id}/policy/evaluate`, { body: { mission_id: id, action: "memory_write", actor: "agent" } });
    assert.equal((verdict.json as { verdict: { decision: string } }).verdict.decision, "deny", "覆盖项要真进判定，不是存了个寂寞");

    const illegal = await api(app, "PUT", `/api/v1/missions/${id}/policy/overrides`, { body: { overrides: { credential_access: "allow" } } });
    assert.equal(illegal.status, 400);

    await api(app, "PUT", `/api/v1/missions/${id}/policy/overrides`, { body: { overrides: { memory_write: null } } });
    const policy = await api(app, "GET", `/api/v1/missions/${id}/policy`);
    const body = policy.json as { config: { overrides: Record<string, string> }; revisions: unknown[] };
    assert.deepEqual(body.config.overrides, {});
    assert.ok(body.revisions.length >= 3, "每次改动一条修订，历史查得回");
  });
});

describe("D11 诊断与 D9 事件重放", () => {
  let app: TestApp;
  before(async () => { app = await boot(); });
  after(async () => { await app.close(); });

  it("诊断一页看全；诊断包脱敏且不含会话正文", async () => {
    const diag = await api(app, "GET", "/api/v1/diagnostics");
    assert.equal(diag.status, 200);
    const body = diag.json as { database: { schema_version: number; integrity: { ok: boolean } }; unknown: unknown; worker_errors: unknown[] };
    assert.ok(body.database.schema_version >= 18);
    assert.equal(body.database.integrity.ok, true);
    const exported = await api(app, "POST", "/api/v1/diagnostics/export", { body: {} });
    const path = (exported.json as { path: string }).path;
    const bundle = readFileSync(path, "utf8");
    assert.match(bundle, /nexuscore-diagnostics\/1/);
    assert.ok(!bundle.includes("test-token"));
  });

  it("团队事件断线重放：给游标补齐且不重复，不给游标保持旧行为", async () => {
    app.teams!.emitEvent("team-x", "worker.error" as never, { n: 1 });
    const second = app.teams!.emitEvent("team-x", "worker.error" as never, { n: 2 });
    app.teams!.emitEvent("team-x", "worker.error" as never, { n: 3 });

    const collect = (query: string) => new Promise<{ messages: { type: string; event?: { seq: number } }[]; ws: WebSocket }>((resolve, reject) => {
      const ws = new WebSocket(`${app.base.replace("http", "ws")}/ws?token=test-token&after_seq=0${query}`);
      const messages: { type: string; event?: { seq: number } }[] = [];
      ws.on("message", (data) => {
        const parsed = JSON.parse(String(data)) as { type: string; event?: { seq: number } };
        messages.push(parsed);
        if (parsed.type === "ready") resolve({ messages, ws });
      });
      ws.on("error", reject);
    });

    const replayed = await collect(`&after_team_seq=${second.seq - 1}`);
    const teamSeqs = replayed.messages.filter((m) => m.type === "team.event").map((m) => m.event!.seq);
    assert.deepEqual(teamSeqs, [second.seq, second.seq + 1]);
    // 实时新事件只来一次。
    const live = new Promise<number>((resolve) => {
      replayed.ws.on("message", (data) => {
        const parsed = JSON.parse(String(data)) as { type: string; event?: { seq: number } };
        if (parsed.type === "team.event") resolve(parsed.event!.seq);
      });
    });
    const fresh = app.teams!.emitEvent("team-x", "worker.error" as never, { n: 4 });
    assert.equal(await live, fresh.seq);
    replayed.ws.close();

    const legacy = await collect("");
    assert.equal(legacy.messages.filter((m) => m.type === "team.event").length, 0, "老客户端不给游标就不塞历史");
    legacy.ws.close();
  });
});
