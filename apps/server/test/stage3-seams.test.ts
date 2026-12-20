// 第三阶段五线合并的接缝测试。五条线各自绿不等于拼起来对：A5 的校验
// 不认识 A7 预设会把合法选择全拒，团队超授权躺在自己表里收件箱看不见，
// lead 用工具给成员完全放行绕得过显式确认，超时存了没人消费。这里每条
// 接缝至少一条真路径断言；捕获适配器是替身，验 NexusCore 自己的接线，
// 不冒充真模型端到端（各线的真模型证据在 docs/evidence/）。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  type AdapterEvent,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
  type HarnessDescriptor,
} from "@nexuscore/contracts";
import { fakeChild } from "../src/adapters/common/fake.js";
import { RunDiagnostics, runLineChild } from "../src/adapters/common/process.js";
import { createApp, type AppHandle } from "../src/app.js";
import { validateSelection } from "../src/settings/selection.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const roots: string[] = [];
const booted: AppHandle[] = [];
after(async () => {
  for (const app of booted) await app.close().catch(() => undefined);
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

class CapturingAdapter implements HarnessAdapter {
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  readonly tool_channel = "mcp_stdio" as const;
  readonly inputs: AdapterRunInput[] = [];
  constructor(readonly id = "capture") {}
  async describe(): Promise<HarnessDescriptor> {
    return {
      id: this.id, name: this.id, description: "捕获", installed: true, version: "1",
      auth_state: "configured", availability: "ready", unavailable_reason: null,
      capabilities: { streaming: true, resume: true, cancel: true, models: false, slots: false, profiles: false, permission_modes: [], efforts: [] },
      models: [],
    };
  }
  run(input: AdapterRunInput): AdapterRun {
    this.inputs.push(input);
    const events = (async function* (): AsyncGenerator<AdapterEvent> {
      yield { type: "harness.session", data: { harness_session_id: `native-${input.session_id}` } };
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: "收到" } };
      yield { type: "usage", data: { usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null, total_tokens: 120, source: "provider", final: true } } };
    })();
    return { events, cancel: async () => undefined };
  }
}

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-stage3-"));
  roots.push(dir);
  const capture = new CapturingAdapter();
  const app = await createApp(
    { NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "stage3" },
    [capture],
    { teams: { startWorker: false }, missions: { startWorker: false }, nxmAutomation: { startWorker: false } },
  );
  booted.push(app);
  const address = app.server.app.server.address() as { port: number };
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: { authorization: "Bearer stage3", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, json: (await response.json()) as Json };
  };
  return { app, capture, dir, api };
}

function descriptor(id: string, permissionModes: string[], slots = false): HarnessDescriptor {
  return {
    id, name: id, description: "", installed: true, version: "1", auth_state: "configured",
    availability: "ready", unavailable_reason: null,
    capabilities: { streaming: true, resume: true, cancel: true, models: true, slots, profiles: false, permission_modes: permissionModes, efforts: ["low", "high"] },
    models: [],
  };
}

describe("接缝：A5 校验认 A7 预设", () => {
  it("预设不拿原生清单验；表达不了的建会话当场拒；槽位收窄对只读照算", () => {
    const claude = descriptor("claude-code", ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions", "auto", "manual"]);
    validateSelection(claude, {}, { permission_mode: "read_only" });
    validateSelection(claude, {}, { permission_mode: "ask" });
    validateSelection(claude, {}, { permission_mode: "plan" });
    assert.throws(() => validateSelection(claude, {}, { permission_mode: "yolo" }), /不属于/);

    const hermes = descriptor("hermes", []);
    validateSelection(hermes, {}, { permission_mode: "workspace" });
    assert.throws(() => validateSelection(hermes, {}, { permission_mode: "read_only" }), /只读强制不了/);
    assert.throws(() => validateSelection(hermes, {}, { permission_mode: "ask" }), /表达不了/);

    const dsh = descriptor("dsh", ["read-only", "workspace-write", "danger-full-access"], true);
    const adapter = {
      slotCapabilities: () => [
        { id: "k1", version: "0.1.7", permission_modes: [], basis: "包内特征", usable: true, note: null },
        { id: "k2", version: "0.3.0", permission_modes: ["read-only", "workspace-write", "danger-full-access"], basis: "包内特征", usable: true, note: null },
      ],
    };
    validateSelection(dsh, adapter, { permission_mode: "read_only", harness_slot: "k2" });
    validateSelection(dsh, adapter, { permission_mode: "workspace", harness_slot: "k1" }); // 旧槽位能跑，每轮警告
    assert.throws(() => validateSelection(dsh, adapter, { permission_mode: "read_only", harness_slot: "k1" }), /没权限旗|没有权限旗/);
    assert.throws(() => validateSelection(dsh, adapter, { permission_mode: "read_only" }), /先选槽位/);
    assert.throws(() => validateSelection(dsh, adapter, { permission_mode: "plan-mode", harness_slot: "k2" }), /不支持权限模式|不属于/);
    assert.throws(() => validateSelection(dsh, adapter, { permission_mode: "ask", harness_slot: "k2" }), /表达不了/);
  });
});

describe("接缝：团队工具过预算闸，超授权进统一收件箱", () => {
  it("lead 给成员完全放行要批；收件箱批准真建人带 brief；拒绝两边同步", async () => {
    const { app, api } = await boot();
    const parent = await app.runtime.createSession({ harness: "capture", title: "主会话" });
    const cred = app.toolBridge.issueCredential(app.store.getSession(parent.id)!, "t-lead").credential;
    const call = (n: string, a: Record<string, unknown>) => app.toolBridge.callTool(cred, n, a, "in_process") as Promise<Json>;
    await call("nexus_team.create_team", { name: "接缝队" });

    const pending = await call("nexus_team.spawn_member", {
      name: "阿放", permission_mode: "full_access", brief: "你负责重构，背景都在这条里。",
    });
    assert.equal(pending.status, "pending_approval", "模型发起的完全放行没进审批");
    const teamId = app.store.listTeams(parent.id)[0]!.id;
    assert.equal(app.store.listTeamMembers(teamId).filter((m) => !m.removed_at).length, 1, "没批人就建出来了");

    const inbox = await api("GET", "/api/v1/approvals?status=pending");
    const item = (inbox.json.items as Json[]).find((i) => i.kind === "team_approval");
    assert.ok(item !== undefined, "统一收件箱看不见团队超授权");
    assert.match(item.summary, /完全放行/);
    // 高风险不进批量批准
    const batch = await api("POST", "/api/v1/approvals/batch-decide", {
      items: [{ id: item.id, decision: "allow_once", action_hash: item.action_hash, version: item.version }],
    });
    assert.equal(batch.json.results[0].ok, false);

    const decided = await api("POST", `/api/v1/approvals/${item.id}/decide`, {
      decision: "allow_once", action_hash: item.action_hash, version: item.version,
    });
    assert.equal(decided.status, 200, JSON.stringify(decided.json));
    const members = app.store.listTeamMembers(teamId).filter((m) => !m.removed_at);
    assert.equal(members.length, 2, "收件箱批准了但人没建出来");
    assert.equal(decided.json.execution.result.brief_sent, true, "brief 批准后丢了");
    assert.equal(app.teams.listApprovals(teamId)[0]!["status"], "approved");

    // 第二条走拒绝：收件箱拒了，团队执行记录一起收
    const pending2 = await call("nexus_team.spawn_member", { name: "阿拒", permission_mode: "full_access" });
    const inbox2 = await api("GET", "/api/v1/approvals?status=pending");
    const item2 = (inbox2.json.items as Json[]).find((i) => i.id === pending2.approval.id)!;
    await api("POST", `/api/v1/approvals/${item2.id}/decide`, {
      decision: "deny", action_hash: item2.action_hash, version: item2.version,
    });
    assert.equal(app.teams.listApprovals(teamId).find((a) => a["id"] === item2.id)!["status"], "rejected");
    assert.equal(app.store.listTeamMembers(teamId).filter((m) => !m.removed_at).length, 2);
  });

  it("全局池见底时花钱的团队工具被闸拦，免费的照常", async () => {
    const { app } = await boot();
    const parent = await app.runtime.createSession({ harness: "capture", title: "预算队" });
    const cred = app.toolBridge.issueCredential(app.store.getSession(parent.id)!, "t-budget").credential;
    const call = (n: string, a: Record<string, unknown>) => app.toolBridge.callTool(cred, n, a, "in_process") as Promise<Json>;
    await call("nexus_team.create_team", { name: "预算队" });
    const ts = new Date().toISOString();
    app.store.db.prepare(
      `INSERT INTO resource_pools (id,scope,mission_id,metric,period,hard_limit,name,created_at,updated_at)
       VALUES ('pool-global-s3','global',NULL,'tokens','monthly',1,'全局池',?,?)`,
    ).run(ts, ts);
    await assert.rejects(() => call("nexus_team.spawn_member", { name: "阿贵" }), /预算闸拦下/);
    await assert.rejects(
      () => call("nexus_team.create_task", { title: "活", description: "干" }),
      /预算闸拦下/,
    );
    const status = await call("nexus_team.status", {});
    assert.ok(status.team !== undefined, "免费工具也被闸误拦");
  });
});

describe("接缝：记忆注入与团队成员", () => {
  it("成员和 lead 的轮次都带团队作用域和团队工具说明", async () => {
    const { app, capture, dir } = await boot();
    const ws = join(dir, "ws");
    mkdirSync(ws);
    const parent = await app.runtime.createSession({ harness: "capture", title: "主", workspace_path: ws });
    const cred = app.toolBridge.issueCredential(app.store.getSession(parent.id)!, "t-mem").credential;
    const call = (n: string, a: Record<string, unknown>) => app.toolBridge.callTool(cred, n, a, "in_process") as Promise<Json>;
    await call("nexus_team.create_team", { name: "记忆队" });
    const spawned = await call("nexus_team.spawn_member", { name: "阿记" });
    const teamId = app.store.listTeams(parent.id)[0]!.id;
    const memberSession = spawned.member.session_id as string;

    for (const sessionId of [memberSession, parent.id]) {
      const posted = await app.runtime.postMessage(sessionId, "干活");
      for (let i = 0; i < 200 && app.store.getTurn(posted.turn_id)?.status === "running"; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const input = capture.inputs.filter((i) => i.session_id === sessionId).at(-1)!;
      const scopeIds = (input.memory_injection?.scopes ?? []).map((s) => s.id);
      assert.ok(scopeIds.includes(`scope_team_${teamId}`), `${sessionId} 的注入没团队作用域：${scopeIds.join(",")}`);
      assert.match(input.memory_injection!.instruction_template, /NexusCore 团队/);
      assert.ok(input.tool_channel?.tools.some((t) => t.startsWith("nexus_team.")), "通道里没团队工具");
    }
    // 成员私有作用域不串给 lead
    const leadInput = capture.inputs.filter((i) => i.session_id === parent.id).at(-1)!;
    const memberInput = capture.inputs.filter((i) => i.session_id === memberSession).at(-1)!;
    const memberPrivate = (memberInput.memory_injection?.scopes ?? []).filter((s) => s.kind === "agent").map((s) => s.id);
    const leadScopes = (leadInput.memory_injection?.scopes ?? []).map((s) => s.id);
    assert.ok(memberPrivate.length > 0);
    assert.ok(memberPrivate.every((id) => !leadScopes.includes(id)), "成员私有作用域漏给 lead");
  });
});

describe("接缝：A9 公共运行时消费超时，等审批暂停", () => {
  it("总时限真杀挂住的进程；挂在审批上的时间整段还给轮次", async () => {
    async function run(pausedMs: number) {
      const child = fakeChild({ hang: true });
      const started = Date.now();
      const gen = runLineChild(
        child,
        {
          harness: "capture", platform: "linux", diagnostics: new RunDiagnostics(),
          isAborted: () => false, totalTimeoutMs: 300, silenceNoticeMs: 0,
          isPaused: () => Date.now() - started < pausedMs,
        },
        () => [],
      );
      let step = await gen.next();
      while (!step.done) step = await gen.next();
      return { outcome: step.value, elapsed: Date.now() - started };
    }
    const plain = await run(0);
    assert.equal(plain.outcome.timedOut, true);
    assert.ok(plain.elapsed < 700, `没暂停却等了 ${plain.elapsed}ms`);
    const paused = await run(500);
    assert.equal(paused.outcome.timedOut, true);
    assert.ok(paused.elapsed >= 700, `等审批的时间没还给轮次，只跑了 ${paused.elapsed}ms`);
  });
});
