import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES, NxcError, type AdapterEvent, type AdapterRunInput, type Usage } from "@nexuscore/contracts";
import { AntigravityAdapter, buildAgyMcpSettings, fakeProcess, type SpawnImpl } from "../src/adapters/antigravity.js";
import { api, boot, sessionOf, type TestApp } from "./support.js";

const fixtureDir = join(import.meta.dirname, "..", "..", "test", "fixtures", "antigravity");
const apps: TestApp[] = [];
const SECRET = "sk-fixture-secret-token-value";
const HEX = "deadbeefdeadbeefdeadbeefdeadbeef";

after(async () => {
  for (const app of apps) await app.close();
});

function scratch(): { root: string; data: string; home: string; work: string } {
  const root = mkdtempSync(join(tmpdir(), "agy-"));
  const data = join(root, "data");
  const home = join(root, "home");
  const work = join(root, "work");
  mkdirSync(data, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  return { root, data, home, work };
}

function plantExe(parent: string): string {
  const exe = join(parent, "agy.exe");
  writeFileSync(exe, "");
  return exe;
}

function writeConfig(
  data: string,
  config: { exe?: string; blocked?: boolean; blocked_reason?: string; mode?: string },
): void {
  const dir = join(data, "harness", "antigravity");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
}

function input(over: Partial<AdapterRunInput> = {}): AdapterRunInput {
  return {
    session_id: "sess-1",
    turn_id: "turn-1",
    ordinal: 1,
    text: "你好",
    harness_session_id: null,
    model: null,
    effort: null,
    permission_mode: null,
    workspace_path: null,
    harness_slot: null,
    harness_profile: null,
    signal: new AbortController().signal,
    ...over,
  };
}

async function collect(events: AsyncIterable<AdapterEvent>): Promise<AdapterEvent[]> {
  const out: AdapterEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function recordingSpawn(script: ReturnType<typeof fakeProcess> | Error): {
  spawn: SpawnImpl;
  calls: { command: string; args: readonly string[]; cwd: unknown; env: NodeJS.ProcessEnv | undefined }[];
} {
  const calls: { command: string; args: readonly string[]; cwd: unknown; env: NodeJS.ProcessEnv | undefined }[] = [];
  const spawn: SpawnImpl = (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd, env: options.env as NodeJS.ProcessEnv | undefined });
    if (script instanceof Error) throw script;
    return script;
  };
  return { spawn, calls };
}

function fixture(name: string): string {
  return readFileSync(join(fixtureDir, name), "utf8");
}

function adapterWith(
  dir: ReturnType<typeof scratch>,
  stdout: string,
  exitCode = 0,
  stderr = "",
  hang = false,
): {
  adapter: AntigravityAdapter;
  calls: ReturnType<typeof recordingSpawn>["calls"];
  proc: ReturnType<typeof fakeProcess>;
  exe: string;
} {
  const exe = plantExe(dir.root);
  const proc = fakeProcess({ stdout: [stdout], stderr: stderr === "" ? [] : [stderr], exitCode, hang });
  const recorded = recordingSpawn(proc);
  const adapter = new AntigravityAdapter({
    dataDir: dir.data,
    homeDir: dir.home,
    exePath: exe,
    platform: "linux",
    spawnImpl: recorded.spawn,
  });
  return { adapter, calls: recorded.calls, proc, exe };
}

describe("antigravity describe", () => {
  it("reports not_installed when the exe is missing", async () => {
    const dir = scratch();
    const adapter = new AntigravityAdapter({
      dataDir: dir.data,
      homeDir: dir.home,
      exePath: join(dir.root, "missing.exe"),
    });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, false);
    assert.equal(descriptor.version, null);
    assert.equal(descriptor.availability, "not_installed");
    assert.equal(descriptor.auth_state, "missing");
    assert.match(descriptor.unavailable_reason ?? "", /没找到 Antigravity/);
    assert.equal(descriptor.models.length, 0);
    assert.equal(descriptor.capabilities.models, true); // A5：吃模型参数，目录空也能手填
    assert.deepEqual(descriptor.capabilities.efforts, ["none", "low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(descriptor.capabilities.permission_modes, ["accept-edits", "plan", "auto"]);
  });

  it("reports installed-but-login-unknown for an empty fake exe, never ready (BUG-A1-1)", async () => {
    const dir = scratch();
    const exe = plantExe(dir.root);
    const descriptor = await new AntigravityAdapter({ dataDir: dir.data, exePath: exe }).describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, null);
    assert.equal(descriptor.availability, "not_configured");
    assert.equal(descriptor.auth_state, "unknown");
    assert.equal(descriptor.install_state, "installed_unconfigured");
    assert.match(descriptor.unavailable_reason ?? "", /登录状态探测不到/);
  });

  it("reports blocked from config without hiding that the exe exists", async () => {
    const dir = scratch();
    const exe = plantExe(dir.root);
    writeConfig(dir.data, { exe, blocked: true });
    const descriptor = await new AntigravityAdapter({ dataDir: dir.data, homeDir: dir.home }).describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.availability, "blocked");
    assert.equal(descriptor.auth_state, "blocked");
    assert.match(descriptor.unavailable_reason ?? "", /antigravity\.google\.com\/appeal/);
  });
});

describe("antigravity argv", () => {
  it("keeps the prompt out of argv and sends it as stream-json on stdin", async () => {
    const dir = scratch();
    const { adapter, calls, exe } = adapterWith(dir, fixture("success.ndjson"));
    await collect(
      adapter.run(
        input({
          text: "你好",
          model: "gemini-test",
          effort: "high",
          permission_mode: "plan",
          harness_session_id: "conv-old",
          workspace_path: dir.work,
        }),
      ).events,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, exe);
    const args = calls[0]!.args;
    assert.equal(args.includes("-p"), false);
    assert.equal(args.includes("你好"), false);
    assert.equal(args[args.indexOf("--input-format") + 1], "stream-json");
    assert.equal(args[args.indexOf("--print-timeout") + 1], "840s");
    assert.equal(args[args.indexOf("--mode") + 1], "plan");
    assert.equal(args[args.indexOf("--conversation") + 1], "conv-old");
    assert.equal(calls[0]!.cwd, dir.work);
  });

  it("rejects a bad permission mode without spawning", async () => {
    const dir = scratch();
    const { adapter, calls } = adapterWith(dir, "");
    await assert.rejects(
      () => collect(adapter.run(input({ permission_mode: "yolo", workspace_path: dir.work })).events),
      (error: unknown) => error instanceof NxcError && error.code === ERROR_CODES.HARNESS_NOT_SUPPORTED,
    );
    assert.equal(calls.length, 0);
  });

  it("rejects a bad effort without spawning", async () => {
    const dir = scratch();
    const { adapter, calls } = adapterWith(dir, "");
    await assert.rejects(
      () => collect(adapter.run(input({ effort: "ultra", workspace_path: dir.work })).events),
      (error: unknown) => error instanceof NxcError && error.code === ERROR_CODES.HARNESS_NOT_SUPPORTED,
    );
    assert.equal(calls.length, 0);
  });

  it("accepts a long prompt over stdin instead of rejecting it", async () => {
    const dir = scratch();
    const { adapter, calls, proc } = adapterWith(dir, fixture("success.ndjson"));
    const text = "x".repeat(40000);
    await collect(adapter.run(input({ text, workspace_path: dir.work })).events);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.args.some((a) => a.includes("xxxx")), false);
    assert.equal((JSON.parse(proc.stdinText) as { message: { content: string } }).message.content, text);
  });

  it("refuses a blocked account without spawning", async () => {
    const dir = scratch();
    const exe = plantExe(dir.root);
    writeConfig(dir.data, { blocked: true, blocked_reason: "账号 403" });
    const calls: unknown[] = [];
    const adapter = new AntigravityAdapter({
      dataDir: dir.data,
      exePath: exe,
      spawnImpl: () => {
        calls.push(1);
        return fakeProcess({});
      },
    });
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: dir.work })).events),
      (error: unknown) => error instanceof NxcError && error.code === ERROR_CODES.HARNESS_BLOCKED,
    );
    assert.equal(calls.length, 0);
  });
});

describe("antigravity parse", () => {
  it("maps session, text, tools and a final usage total", async () => {
    const dir = scratch();
    const { adapter } = adapterWith(dir, fixture("success.ndjson"));
    const events = await collect(adapter.run(input({ workspace_path: dir.work })).events);

    assert.deepEqual(events[0]!.data, { harness_session_id: "conv-agy-1" });
    const texts = events.filter((event) => event.type === "item.text.delta");
    assert.deepEqual(
      texts.map((event) => event.data),
      [
        { item_id: "turn-1:text:0", delta: "你好" },
        { item_id: "turn-1:text:1", delta: "，世界" },
      ],
    );
    const reasoning = events.find((event) => event.type === "item.reasoning.delta");
    assert.equal((reasoning!.data as { delta: string }).delta, "先想一下");

    const calls = events.filter((event) => event.type === "item.tool_call");
    const results = events.filter((event) => event.type === "item.tool_result");
    const call = calls[0]!.data as { call_id: string; tool: string; input: unknown };
    const result = results[0]!.data as { call_id: string; status: string; output: unknown };
    assert.equal(call.call_id, "call-1");
    assert.equal(call.tool, "read_file");
    assert.deepEqual(call.input, { path: "a.txt" });
    assert.equal(result.call_id, "call-1");
    assert.equal(result.status, "ok");
    assert.equal(result.output, "file-ok");

    const failed = results[1]!.data as { call_id: string; status: string; error: string | null };
    assert.equal(failed.call_id, "call-2");
    assert.equal(failed.status, "error");
    assert.match(failed.error ?? "", /boom/);

    const usages = events.filter((event) => event.type === "usage");
    assert.equal(usages.length, 2);
    const running = (usages[0]!.data as { usage: Usage }).usage;
    const total = (usages[1]!.data as { usage: Usage }).usage;
    assert.equal(running.final, false);
    assert.equal(running.source, "provider");
    assert.equal(running.input_tokens, 10);
    assert.equal(running.cache_read_tokens, 2);
    assert.equal(total.final, true);
    assert.equal(total.output_tokens, 4);
    assert.equal(total.cache_write_tokens, null);
  });

  it("maps a 403 stderr into HARNESS_BLOCKED and redacts secrets", async () => {
    const dir = scratch();
    const { adapter } = adapterWith(dir, "", 1, fixture("blocked.stderr.txt"));
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: dir.work })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_BLOCKED);
        assert.match(error.message, /403/);
        assert.equal(error.message.includes(SECRET), false);
        assert.match(error.hint ?? "", /申诉|换账号/);
        return true;
      },
    );
  });

  it("maps a plain failure into HARNESS_EXEC_FAILED and redacts secrets", async () => {
    const dir = scratch();
    const { adapter } = adapterWith(dir, fixture("failed.ndjson"), 1, "plain crash");
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: dir.work })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
        assert.match(error.message, /provider rejected/);
        assert.equal(error.message.includes(SECRET), false);
        assert.equal(error.message.includes("Bearer fixture-token"), false);
        assert.equal(error.message.includes(HEX), false);
        return true;
      },
    );
  });

  it("throws AbortError when cancel kills a hung process", async () => {
    const dir = scratch();
    const { adapter, proc } = adapterWith(dir, "", 0, "", true);
    const run = adapter.run(input({ workspace_path: dir.work }));
    const pending = collect(run.events);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await run.cancel();
    await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === "AbortError");
    assert.equal(proc.killed, true);
  });
});

describe("antigravity integration", () => {
  function agyApp(stdout: string, exitCode = 0, stderr = ""): Promise<TestApp> {
    const dir = scratch();
    const exe = plantExe(dir.root);
    const proc = () => fakeProcess({ stdout: [stdout], stderr: stderr === "" ? [] : [stderr], exitCode });
    return boot([
      new AntigravityAdapter({ dataDir: dir.data, homeDir: dir.home, exePath: exe, spawnImpl: proc }),
    ]).then((app) => {
      apps.push(app);
      return app;
    });
  }

  it("runs a turn to succeeded through the http api", async () => {
    const app = await agyApp(fixture("success.ndjson"));
    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "antigravity" } });
    assert.equal(created.status, 201);
    const session = sessionOf(created.json);
    const sent = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "查一下" } });
    assert.equal(sent.status, 202);
    await waitIdle(app, session.id);

    const page = await api(app, "GET", `/api/v1/events?session_id=${session.id}`);
    const events = (page.json as { events: { type: string; data: { status?: string } }[] }).events;
    assert.ok(events.some((event) => event.type === "item.tool_call"));
    assert.ok(events.some((event) => event.type === "usage"));
    const completed = events.find((event) => event.type === "turn.completed");
    assert.equal(completed!.data.status, "succeeded");
  });

  it("marks the turn failed on a failed fixture without crashing", async () => {
    const app = await agyApp(fixture("failed.ndjson"), 1);
    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "antigravity" } });
    const session = sessionOf(created.json);
    await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "炸" } });
    await waitIdle(app, session.id);

    const page = await api(app, "GET", `/api/v1/events?session_id=${session.id}`);
    const events = (page.json as { events: { type: string; data: { status?: string; error?: { code: string } } }[] })
      .events;
    assert.ok(events.some((event) => event.type === "item.text.delta"));
    const completed = events.find((event) => event.type === "turn.completed");
    assert.equal(completed!.data.status, "failed");
    assert.equal(completed!.data.error!.code, ERROR_CODES.HARNESS_EXEC_FAILED);
    assert.equal((await api(app, "GET", "/api/v1/health")).status, 200);
  });

  it("lists mock, cc-haha, dsh, mcode and antigravity by default", async () => {
    const app = await boot();
    apps.push(app);
    const res = await api(app, "GET", "/api/v1/harnesses");
    const harnesses = (res.json as { harnesses: { id: string }[] }).harnesses;
    assert.deepEqual(
      harnesses.map((item) => item.id),
      ["mock", "cc-haha", "dsh", "mcode", "antigravity", "claude-code", "codex", "hermes"],
    );
  });

  it("buildAgyMcpSettings 只按本轮授权工具生成精确 mcp(server/tool) 白名单，不含通配符", () => {
    const settings = buildAgyMcpSettings({
      transport: "mcp_stdio",
      server_name: "nexuscore",
      mcp_config_file: "/tmp/mcp.json",
      bridge_config_file: "/tmp/bridge.json",
      shim_path: "/tmp/shim.js",
      cli_path: "/tmp/cli.js",
      node_path: "/usr/bin/node",
      tools: ["nexus_status.session", "nexus_team.send_message"],
      extra_allowed_tools: ["mcp__nexuscore__nexus_memory_search"],
      expires: "turn_end",
    });
    assert.deepEqual(settings, {
      permissions: {
        allow: [
          "mcp(nexuscore/nexus_status_session)",
          "mcp(nexuscore/nexus_team_send_message)",
          "mcp(nexuscore/nexus_memory_search)",
        ],
      },
    });
    assert.ok(!settings!.permissions.allow.some((rule) => rule.includes("*")));
  });
});

async function waitIdle(app: TestApp, id: string): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const status = sessionOf((await api(app, "GET", `/api/v1/sessions/${id}`)).json).status;
    if (status !== "running") return;
    if (Date.now() > deadline) throw new Error("轮次没结束");
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}
