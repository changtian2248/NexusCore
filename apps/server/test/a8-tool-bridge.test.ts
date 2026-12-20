// A8 工具桥：MCP 协议真握手（真拉起 shim 子进程走 stdio）、清单按授权、
// 负例、审计落库、预算接点默认拒绝、注入增量、Claude 适配器接线。
//
// 边界说清：这里的对端是测试自己写的 JSON-RPC 客户端和捕获适配器，
// 验的是 NexusCore 自己的桥。官方二进制连桥的证据在
// docs/evidence/a8-tool-bridge/（verify-mcp-zero-cost.mjs，mock 401）；
// 真实模型调一次工具等预算，这份测试不冒充它。
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  type AdapterEvent,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
  type HarnessDescriptor,
  type MemoryInjection,
} from "@nexuscore/contracts";
import { ClaudeCodeAdapter, fakeProcess } from "../src/adapters/claude-code.js";
import { createApp, type AppHandle } from "../src/app.js";
import { ToolBridgeService } from "../src/tool-bridge/service.js";
import { builtinRegistry } from "../src/tool-bridge/registry.js";

const TOKEN = "test-owner-token";
const roots: string[] = [];
const booted: AppHandle[] = [];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

after(async () => {
  for (const app of booted) await app.close().catch(() => undefined);
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

class CapturingAdapter implements HarnessAdapter {
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  readonly inputs: AdapterRunInput[] = [];
  failNext = false;
  constructor(
    readonly id: string,
    readonly tool_channel: "mcp_stdio" | "controlled_cli" | "none" = "none",
  ) {}
  async describe(): Promise<HarnessDescriptor> {
    return {
      id: this.id,
      name: this.id,
      description: "捕获适配器",
      installed: true,
      version: "1.0.0",
      auth_state: "configured",
      availability: "ready",
      unavailable_reason: null,
      capabilities: {
        streaming: true,
        resume: true,
        cancel: true,
        models: false,
        slots: false,
        profiles: false,
        permission_modes: [],
        efforts: [],
      },
      models: [],
    };
  }
  run(input: AdapterRunInput): AdapterRun {
    this.inputs.push(input);
    const fail = this.failNext;
    this.failNext = false;
    const events = (async function* (): AsyncGenerator<AdapterEvent> {
      if (fail) throw new Error("401 模拟失败");
      yield { type: "harness.session", data: { harness_session_id: `native-${input.session_id}` } };
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: "好的" } };
    })();
    return { events, cancel: async () => undefined };
  }
}

interface Booted {
  app: AppHandle;
  base: string;
  dir: string;
  wired: CapturingAdapter;
  plain: CapturingAdapter;
  claude: CapturingAdapter;
}

async function boot(): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-a8-"));
  roots.push(dir);
  const wired = new CapturingAdapter("capture", "mcp_stdio");
  const plain = new CapturingAdapter("plain");
  // id 借 claude-code 验会话级注入规划；适配器本体在下面单独测。
  const claude = new CapturingAdapter("claude-code", "mcp_stdio");
  const app = await createApp({ NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN }, [wired, plain, claude], {
    teams: { startWorker: false },
    missions: { startWorker: false },
    nxmAutomation: { startWorker: false },
  });
  // C10：假适配器借真执行器 id，像用户放宽那样切兼容（闸在 c10 测试里真测）。
  app.memoryTakeover.patchSettings({ default_mode: "compat" });
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  booted.push(app);
  return { app, base: `http://127.0.0.1:${address.port}`, dir, wired, plain, claude };
}

async function api(
  b: Booted,
  method: string,
  path: string,
  options: { body?: unknown; token?: string | null; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token !== null) headers["authorization"] = `Bearer ${options.token ?? TOKEN}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const response = await fetch(`${b.base}${path}`, init);
  const text = await response.text();
  return { status: response.status, json: text === "" ? {} : (JSON.parse(text) as Json) };
}

async function grantedSession(b: Booted, harness = "capture", title = "会话"): Promise<string> {
  const session = await b.app.runtime.createSession({ harness, title });
  b.app.memory.grantScope({ kind: "owner" }, "scope_user_default", {
    principal_kind: "session",
    principal_id: session.id,
    can_read: true,
    can_write: true,
    can_forget: true,
  });
  return session.id;
}

async function waitTurn(app: AppHandle, turnId: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (app.store.getTurn(turnId)?.status !== "running") return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("回合没结束");
}

/** 真拉起 shim 子进程，逐行 JSON-RPC。 */
class McpClient {
  private id = 0;
  private readonly pending = new Map<number, (v: Json) => void>();
  constructor(private readonly child: ChildProcess) {
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (line.trim() === "") return;
      const msg = JSON.parse(line) as Json;
      const resolve = this.pending.get(msg.id as number);
      if (resolve) {
        this.pending.delete(msg.id as number);
        resolve(msg);
      }
    });
  }
  static start(nodePath: string, shimPath: string, bridgeConfig: string): McpClient {
    return new McpClient(
      spawn(nodePath, [shimPath], {
        env: { ...process.env, NEXUSCORE_TOOL_BRIDGE_CONFIG: bridgeConfig },
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
  }
  call(method: string, params?: unknown): Promise<Json> {
    this.id += 1;
    const id = this.id;
    const promise = new Promise<Json>((r) => this.pending.set(id, r));
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return promise;
  }
  notify(method: string, params?: unknown): void {
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }
  close(): void {
    this.child.stdin!.end();
    this.child.kill();
  }
}

describe("A8 MCP 协议（真 shim 子进程）", () => {
  it("握手、清单、状态工具、记忆写入再查回、未知方法、通知不回包", async () => {
    const b = await boot();
    const id = await grantedSession(b);
    const session = b.app.store.getSession(id)!;
    const channel = await b.app.toolBridge.prepareTurn(session, "turn-mcp", "mcp_stdio");
    const client = McpClient.start(channel.handle.node_path, channel.handle.shim_path, channel.handle.bridge_config_file);
    try {
      const init = await client.call("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "a8-test", version: "1" },
      });
      assert.equal(init.result.protocolVersion, "2025-06-18");
      assert.equal(init.result.serverInfo.name, "nexuscore");
      assert.ok(init.result.capabilities.tools);
      client.notify("notifications/initialized");
      assert.deepEqual((await client.call("ping")).result, {});

      const list = await client.call("tools/list");
      const names = list.result.tools.map((t: Json) => t.name);
      assert.ok(names.includes("nexus_status_session"));
      assert.ok(names.includes("nexus_memory_upsert"));
      assert.ok(names.every((n: string) => /^[a-zA-Z0-9_-]+$/.test(n)), "MCP 工具名不许有点");
      for (const tool of list.result.tools) {
        assert.equal(tool.inputSchema.type, "object");
        assert.ok(tool.description.length > 10);
      }

      const status = await client.call("tools/call", {
        name: "nexus_status_session",
        arguments: { echo: "a8-ping" },
      });
      assert.equal(status.result.isError, false);
      assert.equal(status.result.structuredContent.echo, "a8-ping");
      assert.equal(status.result.structuredContent.session_id, id);
      assert.equal(status.result.structuredContent.affiliation, "normal");

      const upsert = await client.call("tools/call", {
        name: "nexus_memory_upsert",
        arguments: {
          scope_id: "scope_user_default",
          type: "project",
          title: "桥上写入的决策",
          summary: "A8 测试",
          body_md: "经 MCP shim 真写进记忆库的一条。",
          tags: ["a8"],
          source_refs: [],
          idempotency_key: "a8-mcp-1",
        },
      });
      assert.equal(upsert.result.isError, false, JSON.stringify(upsert));
      const search = await client.call("tools/call", {
        name: "nexus_memory_search",
        arguments: { scope_id: "scope_user_default", query: "桥上写入" },
      });
      assert.equal(search.result.isError, false);
      assert.ok(JSON.stringify(search.result).includes("桥上写入的决策"));

      // 参数不合法是工具错误（模型看得见原因），不是协议错误。
      const bad = await client.call("tools/call", { name: "nexus_memory_read", arguments: {} });
      assert.equal(bad.result.isError, true);
      const unknownMethod = await client.call("resources/list");
      assert.equal(unknownMethod.error.code, -32601);
      const unknownTool = await client.call("tools/call", { name: "nexus_nope", arguments: {} });
      assert.equal(unknownTool.result.isError, true);
    } finally {
      client.close();
      await channel.close();
    }
    // 审计：成功的、失败的都落库，身份/工具/耗时齐全。
    const audit = b.app.toolBridge.store.listAudit({ sessionId: id });
    assert.ok(audit.some((a) => a.tool === "nexus_memory.upsert" && a.result === "ok" && a.transport === "mcp_stdio"));
    assert.ok(audit.some((a) => a.result === "error"));
    assert.ok(audit.every((a) => a.turn_id === "turn-mcp" && a.affiliation === "normal"));
  });

  it("受控 CLI：同一桥、同一身份，退出码分语义", async () => {
    const b = await boot();
    const id = await grantedSession(b);
    const channel = await b.app.toolBridge.prepareTurn(b.app.store.getSession(id)!, "turn-cli", "controlled_cli");
    const run = (args: string[], stdin?: string) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun) => {
        const child = spawn(channel.handle.node_path, [channel.handle.cli_path, ...args], {
          env: { ...process.env, NEXUSCORE_TOOL_BRIDGE_CONFIG: channel.handle.bridge_config_file },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => (stdout += c));
        child.stderr.on("data", (c) => (stderr += c));
        child.on("close", (code) => resolveRun({ code, stdout, stderr }));
        child.stdin.end(stdin ?? "");
      });
    try {
      const list = await run(["list"]);
      assert.equal(list.code, 0, list.stderr);
      assert.ok(list.stdout.includes("nexus_memory.search"));
      const call = await run(["call", "nexus_status.session", "-"], '{"echo":"cli"}');
      assert.equal(call.code, 0, call.stderr);
      assert.equal((JSON.parse(call.stdout) as Json).echo, "cli");
      const denied = await run(["call", "nexus_memory.search", '{"scope_id":"scope_nope"}']);
      assert.ok(denied.code === 3 || denied.code === 4);
      assert.equal((await run(["bogus"])).code, 2);
    } finally {
      await channel.close();
    }
    // 桥关了之后 CLI 如实报不可达，不装成功。
    const after = await run(["list"]).catch(() => null);
    assert.ok(after === null || after.code !== 0);
  });
});

describe("A8 清单就是权限面", () => {
  it("审查员零记忆、内部零记忆、团队/使命带归属、隐私模式裁清单", async () => {
    const b = await boot();
    const normal = await grantedSession(b, "capture", "普通");
    const names = (sessionId: string) =>
      b.app.toolBridge.grantedTools(b.app.store.getSession(sessionId)!).map((t) => t.name);
    assert.ok(names(normal).includes("nexus_memory.upsert"));

    // 审查员：就算挂着使命、就算记忆模式是 default，清单里也没有记忆工具。
    const reviewer = await b.app.runtime.createSession({ harness: "capture", title: "审查" });
    b.app.store.db
      .prepare(
        `INSERT INTO review_runs (id, mission_id, reviewer_session_id, harness_id, status, isolation_json, created_at)
         VALUES ('rr1', 'm1', ?, 'capture', 'running', '{}', ?)`,
      )
      .run(reviewer.id, new Date().toISOString());
    assert.deepEqual(names(reviewer.id), ["nexus_status.session"]);
    assert.equal(b.app.toolBridge.affiliationOf(b.app.store.getSession(reviewer.id)!).kind, "reviewer");

    // C7 后内部看 kind 字段：起名 NexusMemory 的普通会话照常有工具。
    const titled = await b.app.runtime.createSession({ harness: "capture", title: "NexusMemory 笔记" });
    assert.ok(names(titled.id).includes("nexus_memory.search"));
    const internal = await b.app.runtime.createSession({ harness: "capture", title: "提取" }, { kind: "internal" });
    assert.deepEqual(names(internal.id), ["nexus_status.session"]);

    // 团队成员与使命：归属带上 id，记忆工具还在（团队/使命工具等各线注册）。
    const member = await grantedSession(b, "capture", "成员");
    const now = new Date().toISOString();
    b.app.store.db
      .prepare(
        `INSERT INTO teams (id, name, parent_session_id, status, max_messages, created_at, updated_at)
         VALUES ('team1', 't', ?, 'active', 10, ?, ?)`,
      )
      .run(normal, now, now);
    b.app.store.db
      .prepare(
        `INSERT INTO team_members (id, team_id, name, role, harness_id, status, session_id, created_at, updated_at)
         VALUES ('mem1', 'team1', 'm', 'worker', 'capture', 'idle', ?, ?, ?)`,
      )
      .run(member, now, now);
    const memberAff = b.app.toolBridge.affiliationOf(b.app.store.getSession(member)!);
    assert.deepEqual([memberAff.kind, memberAff.team_id, memberAff.member_id], ["team_member", "team1", "mem1"]);
    assert.ok(names(member).includes("nexus_memory.search"));

    const mission = await b.app.runtime.createSession({ harness: "capture", title: "使命" }, { missionId: "mission1" });
    assert.equal(b.app.toolBridge.affiliationOf(b.app.store.getSession(mission.id)!).kind, "mission");

    // 隐私模式：no_read 没检索没遗忘，read_only 没写入，disabled 只剩状态。
    const setMode = (mode: string) =>
      api(b, "PATCH", `/api/v1/sessions/${normal}/memory-settings`, { body: { mode } });
    await setMode("no_read");
    assert.ok(!names(normal).includes("nexus_memory.search"));
    assert.ok(!names(normal).includes("nexus_memory.forget"));
    assert.ok(names(normal).includes("nexus_memory.upsert"));
    await setMode("read_only");
    assert.ok(names(normal).includes("nexus_memory.search"));
    assert.ok(!names(normal).includes("nexus_memory.upsert"));
    await setMode("disabled");
    assert.ok(names(normal).every((n) => !n.startsWith("nexus_memory.")), "关记忆只裁记忆工具，团队工具还在");
    assert.ok(names(normal).includes("nexus_team.create_team"));
  });
});

describe("A8 负例", () => {
  it("审查员凭据调记忆被拒、无凭据被拒、跨会话被拒、过期/吊销被拒", async () => {
    const b = await boot();
    const id = await grantedSession(b);
    const reviewer = await b.app.runtime.createSession({ harness: "capture", title: "审查" });
    b.app.store.db
      .prepare(
        `INSERT INTO review_runs (id, mission_id, reviewer_session_id, harness_id, status, isolation_json, created_at)
         VALUES ('rr2', 'm1', ?, 'capture', 'running', '{}', ?)`,
      )
      .run(reviewer.id, new Date().toISOString());
    const bridge = b.app.toolBridge;
    const reviewerCred = bridge.issueCredential(b.app.store.getSession(reviewer.id)!, "t-rev");
    await assert.rejects(
      () => bridge.callTool(reviewerCred.credential, "nexus_memory.search", { scope_id: "scope_user_default" }, "in_process"),
      /没有 nexus_memory\.search 的授权/,
    );
    // HTTP 工具端点同样拒，自报头也救不了。
    const viaHttp = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.search", {
      body: { scope_id: "scope_user_default" },
      token: reviewerCred.capability,
      headers: { "x-nexus-session-id": id },
    });
    assert.equal(viaHttp.status, 403);

    const channel = await bridge.prepareTurn(b.app.store.getSession(id)!, "t-neg", "mcp_stdio");
    const config = JSON.parse(readFileSync(channel.handle.bridge_config_file, "utf8")) as Json;
    const post = (token?: string) =>
      fetch(`${config.endpoint}/tools/call`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ name: "nexus_status.session", arguments: {} }),
      });
    assert.equal((await post()).status, 401, "无凭据没被拒");
    assert.equal((await post("nxt_deadbeef".padEnd(68, "0"))).status, 401);
    // 别的会话还活着的 capability 敲这个轮次的桥，照样进不来。
    assert.equal((await post(reviewerCred.capability)).status, 401);
    assert.equal((await post(config.capability)).status, 200);
    await channel.close();
    // 轮次结束：capability 立刻作废，文件也删了。
    assert.equal(bridge.authenticate(config.capability), null);
    assert.ok(!existsSync(channel.handle.bridge_config_file));
    assert.equal(
      (await api(b, "POST", "/api/v1/memory/tools/nexus_memory.search", { body: { scope_id: "x" }, token: config.capability })).status,
      401,
    );

    // 过期：把过期时间拨到过去，认不出来。
    const expiring = bridge.issueCredential(b.app.store.getSession(id)!, "t-exp");
    b.app.store.db
      .prepare("UPDATE tool_bridge_credentials SET expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", expiring.credential.credential_id);
    assert.equal(bridge.authenticate(expiring.capability), null);

    // 智能体凭据调主人面 API：审批、预算、备份、事件全 403（不能自批）。
    const live = bridge.issueCredential(b.app.store.getSession(id)!, "t-live");
    for (const [method, path] of [
      ["POST", "/api/v1/missions/m1/decisions/d1/respond"],
      ["POST", "/api/v1/missions/m1/budget/increase"],
      ["POST", "/api/v1/backups"],
      ["GET", "/api/v1/events?after_seq=0"],
      ["GET", `/api/v1/sessions/${id}/tool-audit`],
    ] as const) {
      const res = await api(b, method, path, { ...(method === "GET" ? {} : { body: {} }), token: live.capability });
      assert.equal(res.status, 403, `${path} 没被拒`);
    }
    // 敲门尝试也进审计。
    assert.ok(bridge.store.listAudit({ limit: 500 }).some((a) => a.credential_id === null && a.result === "denied"));
  });

  it("审计脱敏：正文不进审计、密钥形态抹掉；预算接点默认拒付费工具", async () => {
    const b = await boot();
    const id = await grantedSession(b);
    const bridge = b.app.toolBridge;
    const cred = bridge.issueCredential(b.app.store.getSession(id)!, "t-audit");
    await bridge.callTool(
      cred.credential,
      "nexus_memory.upsert",
      {
        scope_id: "scope_user_default",
        type: "project",
        title: "短标题",
        summary: "",
        body_md: `长正文${"秘密内容".repeat(60)}`,
        tags: [],
        source_refs: [],
        idempotency_key: "a8-audit-1",
      },
      "in_process",
    );
    await bridge
      .callTool(cred.credential, "nexus_status.session", { echo: "sk-ant-1234567890abcdef" }, "in_process")
      .catch(() => undefined);
    const audit = bridge.store.listAudit({ sessionId: id });
    const joined = JSON.stringify(audit);
    assert.ok(!joined.includes("秘密内容秘密内容"), "记忆正文进了审计库");
    assert.ok(!joined.includes("sk-ant-1234567890"), "密钥形态没抹掉");
    assert.ok(joined.includes("<text:"));

    // 预算接点：要预算的工具在 B 线接进来之前默认拒绝；接了真判定才放行并结算。
    const registry = builtinRegistry({ memory: () => b.app.memory });
    registry.register({
      name: "nexus_test.paid",
      mcp_name: "nexus_test_paid",
      description: "会花钱的假工具",
      input_schema: { type: "object", properties: {} },
      budget: "required",
      handler: () => ({ spent: true }),
    });
    const defaultBridge = new ToolBridgeService(b.app.store, { dataDir: b.dir, memory: () => b.app.memory, registry });
    const c1 = defaultBridge.issueCredential(b.app.store.getSession(id)!, "t-paid");
    assert.ok(c1.credential.tools.includes("nexus_test.paid"));
    await assert.rejects(() => defaultBridge.callTool(c1.credential, "nexus_test.paid", {}, "in_process"), /默认拒绝/);

    const seen: string[] = [];
    const gated = new ToolBridgeService(b.app.store, {
      dataDir: b.dir,
      memory: () => b.app.memory,
      registry,
      budgetGate: {
        authorize: ({ tool, budget }) => {
          seen.push(`authorize:${tool}:${budget}`);
          return { allow: true, reason: null, reservation_id: "r1" };
        },
        settle: ({ reservation_id, ok }) => {
          seen.push(`settle:${reservation_id}:${ok}`);
        },
      },
    });
    const c2 = gated.issueCredential(b.app.store.getSession(id)!, "t-paid-2");
    assert.deepEqual(await gated.callTool(c2.credential, "nexus_test.paid", {}, "in_process"), { spent: true });
    assert.deepEqual(seen, ["authorize:nexus_test.paid:required", "settle:r1:true"]);
  });
});

describe("A8 运行时接线与注入", () => {
  it("接通的家拿到桥和真清单模板；没接通的家明说调不了；轮次结束桥就死", async () => {
    const b = await boot();
    const id = await grantedSession(b);
    const turn = await b.app.runtime.postMessage(id, "你好");
    await waitTurn(b.app, turn.turn_id);
    const input = b.wired.inputs.at(-1)!;
    assert.ok(input.tool_channel, "适配器没拿到工具通道");
    assert.ok(input.tool_channel.tools.includes("nexus_memory.upsert"));
    assert.ok(input.memory_injection!.instruction_template.includes("nexus_memory_upsert"));
    assert.ok(input.memory_injection!.instruction_template.includes("mcp__nexuscore__"));
    // capability 不进 prompt/句柄字段，只在 0600 文件里；轮次结束后文件没了。
    assert.ok(!JSON.stringify(input.tool_channel).includes("nxt_"));
    assert.ok(!input.memory_injection!.instruction_template.includes("nxt_"));
    assert.ok(!existsSync(input.tool_channel.bridge_config_file), "轮次结束桥配置还在");
    assert.equal(b.app.toolBridge.store.listCredentials(id)[0]!.revoked_at !== null, true);

    const plainId = await grantedSession(b, "plain", "没接通");
    const t2 = await b.app.runtime.postMessage(plainId, "记住这个");
    await waitTurn(b.app, t2.turn_id);
    const plainInput = b.plain.inputs.at(-1)!;
    assert.equal(plainInput.tool_channel, null);
    assert.ok(plainInput.memory_injection!.instruction_template.includes("还没有接通"));
    assert.ok(!plainInput.memory_injection!.instruction_template.includes("nexus_memory_upsert"));
  });

  it("会话级注入：首轮全份、没变不投、变了只投增量、失败不记账、关记忆投撤销说明", async () => {
    const b = await boot();
    const id = await grantedSession(b, "claude-code", "注入");
    const send = async (text: string) => {
      const turn = await b.app.runtime.postMessage(id, text);
      await waitTurn(b.app, turn.turn_id);
      return b.claude.inputs.at(-1)!;
    };
    b.app.memory.upsertEntry(
      { kind: "owner" },
      { scope_id: "scope_user_default", type: "user", title: "偏好甲", summary: "甲", body_md: "甲", tags: [], source_refs: [], idempotency_key: "a8-inj-1" },
    );
    const first = await send("一");
    assert.equal(first.injection_delivery, "full");
    assert.ok(first.memory_injection!.index_text.includes("偏好甲"));

    const second = await send("二");
    assert.equal(second.injection_delivery, "none");
    assert.equal(second.memory_injection!.instruction_template, "");
    assert.equal(second.memory_injection!.index_text, "");

    b.app.memory.upsertEntry(
      { kind: "owner" },
      { scope_id: "scope_user_default", type: "user", title: "偏好乙", summary: "乙", body_md: "乙", tags: [], source_refs: [], idempotency_key: "a8-inj-2" },
    );
    const third = await send("三");
    assert.equal(third.injection_delivery, "delta");
    assert.ok(third.memory_injection!.instruction_template.includes("索引更新"));
    assert.ok(third.memory_injection!.instruction_template.includes("偏好乙"));
    assert.ok(!third.memory_injection!.instruction_template.includes("四类记忆"), "增量里不该再塞整份模板");

    // 关掉记忆：投一条不含记忆的撤销说明，工具清单也只剩状态。
    await api(b, "PATCH", `/api/v1/sessions/${id}/memory-settings`, { body: { mode: "disabled" } });
    const fourth = await send("四");
    assert.equal(fourth.injection_delivery, "delta");
    assert.ok(fourth.memory_injection!.instruction_template.includes("关掉了本会话的统一记忆"));
    assert.ok(!fourth.memory_injection!.instruction_template.includes("偏好乙"));
    assert.ok(fourth.tool_channel!.tools.every((n) => !n.startsWith("nexus_memory.")));

    // 首轮失败不记账：新会话第一轮失败，下一轮还是全份。
    const id2 = await grantedSession(b, "claude-code", "失败首轮");
    b.claude.failNext = true;
    const failedTurn = await b.app.runtime.postMessage(id2, "一");
    await waitTurn(b.app, failedTurn.turn_id);
    const retry = await b.app.runtime.postMessage(id2, "二");
    await waitTurn(b.app, retry.turn_id);
    assert.equal(b.claude.inputs.at(-1)!.injection_delivery, "full");
  });

  it("Claude 适配器 argv：mcp-config+strict+只放行清单工具，首轮 system 文件、增量走前缀", async () => {
    const root = mkdtempSync(join(tmpdir(), "nexuscore-a8-claude-"));
    roots.push(root);
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const exe = join(bin, "claude.exe");
    writeFileSync(exe, "exe");
    const calls: { args: readonly string[]; proc: ReturnType<typeof fakeProcess> }[] = [];
    const adapter = new ClaudeCodeAdapter({
      homeDir: root,
      dataDir: root,
      exePath: exe,
      spawnImpl: (_command, args) => {
        const proc = fakeProcess({
          stdout: [
            `${JSON.stringify({ type: "system", subtype: "init", session_id: "s1" })}\n`,
            `${JSON.stringify({ type: "result", subtype: "success", result: "好", session_id: "s1" })}\n`,
          ],
        });
        calls.push({ args, proc });
        return proc;
      },
    });
    const injection: MemoryInjection = {
      session_id: "sess",
      scopes: [],
      instruction_template: "# 记忆指令",
      index_text: "索引甲",
      token_estimate: 10,
      truncated: false,
      memory_enabled: true,
      read_only: false,
      degradation_labels: [], injected: [],
      generated_at: new Date().toISOString(),
    };
    const channel = {
      transport: "mcp_stdio" as const,
      server_name: "nexuscore",
      mcp_config_file: join(root, "mcp.json"),
      bridge_config_file: join(root, "bridge.json"),
      shim_path: join(root, "shim.js"),
      cli_path: join(root, "cli.js"),
      node_path: process.execPath,
      tools: ["nexus_status.session", "nexus_memory.search"],
      expires: "turn_end" as const,
    };
    const base: AdapterRunInput = {
      session_id: "sess",
      turn_id: "t1",
      ordinal: 1,
      text: "你好",
      harness_session_id: null,
      model: null,
      effort: null,
      permission_mode: null,
      workspace_path: root,
      harness_slot: null,
      harness_profile: null,
      signal: new AbortController().signal,
      memory_injection: injection,
      tool_channel: channel,
      injection_delivery: "full",
    };
    for await (const _ of adapter.run(base).events) { /* 收完 */ }
    const args = calls[0]!.args;
    assert.ok(args.includes("--mcp-config") && args.includes("--strict-mcp-config"));
    assert.equal(args[args.indexOf("--allowedTools") + 1], "mcp__nexuscore__nexus_status_session,mcp__nexuscore__nexus_memory_search");
    assert.ok(args.includes("--append-system-prompt-file"), "首轮全份该进 system 文件");
    assert.ok(!args.join(" ").includes("索引甲"), "注入内容不许进 argv");
    assert.ok(!args.join(" ").includes("nxt_"));

    // 增量：system 快照会忽略新文本，所以走用户消息前缀。
    for await (const _ of adapter.run({ ...base, turn_id: "t2", harness_session_id: "s1", injection_delivery: "delta" }).events) { /* 收完 */ }
    const args2 = calls[1]!.args;
    assert.ok(!args2.includes("--append-system-prompt-file"));
    assert.equal(args2.join(" ").includes("记忆指令"), false, "注入不许进 argv");
    assert.ok(calls[1]!.proc.stdinText.includes("记忆指令"), "增量该走 stdin 的消息前缀");
  });

  it("桥配置权限 0600，目录 0700（POSIX）", async () => {
    if (process.platform === "win32") return;
    const b = await boot();
    const id = await grantedSession(b);
    const channel = await b.app.toolBridge.prepareTurn(b.app.store.getSession(id)!, "t-perm", "mcp_stdio");
    assert.equal(statSync(channel.handle.bridge_config_file).mode & 0o777, 0o600);
    assert.equal(statSync(channel.handle.mcp_config_file).mode & 0o777, 0o600);
    await channel.close();
  });
});

describe("A8 真链路证据回放（回放，不是又跑了一次）", () => {
  it("2026-12-20 真实模型样本的工具名和审计形状还和当前注册表对得上", () => {
    const evidence = JSON.parse(
      readFileSync(join(import.meta.dirname, "..", "..", "..", "..", "docs/evidence/a8-tool-bridge/claude-code-real-call.json"), "utf8"),
    ) as Json;
    assert.equal(evidence.verdict, "real_model_tool_call_verified");
    assert.equal(evidence.turn.status, "succeeded");
    const registry = builtinRegistry({ memory: () => null });
    for (const row of evidence.bridge_audit) {
      assert.ok(registry.get(row.tool), `证据里的工具 ${row.tool} 在注册表里没了`);
      assert.equal(row.result, "ok");
      assert.equal(row.transport, "mcp_stdio");
    }
    assert.ok(evidence.memory_entries_after.length >= 1);
    assert.ok(evidence.output_tokens_total < evidence.output_budget);
    // 证据里不许有任何凭据形态。
    assert.ok(!/nx[st]_[0-9a-f]{16,}|sk-[A-Za-z0-9_-]{16,}/.test(JSON.stringify(evidence)));
  });
});
