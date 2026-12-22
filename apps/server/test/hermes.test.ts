import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { EventEmitter } from "node:events";
import { after, describe, it } from "node:test";
import { ERROR_CODES, NxcError, type AdapterEvent, type AdapterRunInput } from "@nexuscore/contracts";
import { HermesAdapter, expandHomeToken, fakeGateway, findHermesInstallHome, resolveHermesShim, type HermesSpawnImpl, type HermesSpawned } from "../src/adapters/hermes.js";
import { api, boot, sessionOf, type TestApp } from "./support.js";

const fixtureDir = join(import.meta.dirname, "..", "..", "test", "fixtures", "hermes");
const apps: TestApp[] = [];

after(async () => {
  for (const app of apps) await app.close();
});

function scratch(): { root: string; data: string; runtime: string; home: string; work: string } {
  const root = mkdtempSync(join(tmpdir(), "hermes-"));
  const data = join(root, "data");
  const runtime = join(root, "runtime");
  const home = join(root, "hermes-home");
  const work = join(root, "work");
  for (const dir of [data, runtime, home, work]) mkdirSync(dir, { recursive: true });
  return { root, data, runtime, home, work };
}

function touch(path: string, body = "x"): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
}

function installRuntime(dir: ReturnType<typeof scratch>, python?: string): string {
  touch(join(dir.runtime, "entry.py"), "# hermes\n");
  touch(join(dir.runtime, "_internal", "tui_gateway", "entry.py"), "# gateway\n");
  const exe = python ?? join(dir.runtime, "python", "python.exe");
  touch(exe, "python");
  return exe;
}

function writeConfig(
  dir: ReturnType<typeof scratch>,
  body: Record<string, unknown>,
): void {
  touch(join(dir.data, "harness", "hermes", "config.json"), JSON.stringify(body));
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

function dataOf(event: AdapterEvent | undefined): Record<string, unknown> {
  return (event?.data ?? {}) as Record<string, unknown>;
}

async function collect(events: AsyncIterable<AdapterEvent>): Promise<AdapterEvent[]> {
  const out: AdapterEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function fixture(name: string): { script: { method?: string; result?: Record<string, unknown>; events?: Record<string, unknown>[] }[] } {
  return JSON.parse(readFileSync(join(fixtureDir, name), "utf8")) as ReturnType<typeof fixture>;
}

function recordingSpawn(proc: ReturnType<typeof fakeGateway> | Error): {
  spawn: HermesSpawnImpl;
  calls: { command: string; args: readonly string[]; cwd: unknown; env: NodeJS.ProcessEnv | undefined }[];
} {
  const calls: { command: string; args: readonly string[]; cwd: unknown; env: NodeJS.ProcessEnv | undefined }[] = [];
  const spawn: HermesSpawnImpl = (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd, env: options.env as NodeJS.ProcessEnv | undefined });
    if (proc instanceof Error) throw proc;
    return proc;
  };
  return { spawn, calls };
}

function sentMethods(proc: { sent: string[] }): string[] {
  return proc.sent
    .map((line) => JSON.parse(line) as { method?: string })
    .filter((message) => message.method)
    .map((message) => message.method!);
}

function sentParams(proc: { sent: string[] }, method: string): Record<string, unknown> {
  const line = proc.sent
    .map((raw) => JSON.parse(raw) as { method?: string; params?: Record<string, unknown> })
    .find((message) => message.method === method);
  return line?.params ?? {};
}

describe("hermes describe", () => {
  it("is not_installed without config.json and never spawns", async () => {
    const dir = scratch();
    let spawned = 0;
    const adapter = new HermesAdapter({
      dataDir: dir.data,
      env: {},
      spawnImpl: () => {
        spawned += 1;
        throw new Error("describe 不应启动进程");
      },
    });
    const descriptor = await adapter.describe();
    assert.equal(spawned, 0);
    assert.equal(descriptor.installed, false);
    assert.equal(descriptor.version, null);
    assert.equal(descriptor.auth_state, "missing");
    assert.equal(descriptor.availability, "not_installed");
    assert.match(descriptor.unavailable_reason ?? "", /没找到 Hermes/);
    assert.equal(/\{/.test(descriptor.unavailable_reason ?? ""), false); // A10：不再把 JSON 结构甩给用户
    assert.deepEqual(descriptor.models, []);
    assert.equal(descriptor.capabilities.streaming, true);
    assert.equal(descriptor.capabilities.resume, true);
    assert.equal(descriptor.capabilities.cancel, true);
    assert.deepEqual(descriptor.capabilities.efforts, ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]); // A5：A2 帮助文本全表
    assert.deepEqual(descriptor.capabilities.permission_modes, []);
  });

  it("is ready when root, python and a non-empty config.yaml exist", async () => {
    const dir = scratch();
    installRuntime(dir);
    touch(join(dir.home, "config.yaml"), "model: default\n");
    writeConfig(dir, { root: dir.runtime, home: dir.home });
    const adapter = new HermesAdapter({ dataDir: dir.data, env: {} });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, null);
    assert.equal(descriptor.auth_state, "configured");
    assert.equal(descriptor.availability, "unverified");
    assert.equal(descriptor.unavailable_reason, null);
    assert.match(descriptor.description, /gateway/);
  });

  it("is not_configured when config.yaml is missing and never reads its contents", async () => {
    const dir = scratch();
    installRuntime(dir);
    writeConfig(dir, { root: dir.runtime, home: dir.home });
    const adapter = new HermesAdapter({ dataDir: dir.data, env: {} });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.availability, "not_configured");
    assert.equal(descriptor.auth_state, "missing");
    assert.match(descriptor.unavailable_reason ?? "", /config\.yaml 不存在/);
  });

  it("reports chat capabilities when channel is chat", async () => {
    const dir = scratch();
    installRuntime(dir);
    touch(join(dir.home, "config.yaml"), "x: 1\n");
    writeConfig(dir, { root: dir.runtime, home: dir.home, channel: "chat" });
    const adapter = new HermesAdapter({ dataDir: dir.data, env: {} });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.availability, "unverified");
    assert.equal(descriptor.capabilities.streaming, true);
    assert.equal(descriptor.capabilities.resume, true);
    assert.equal(descriptor.capabilities.cancel, true);
    assert.match(descriptor.description, /stream-json/);
  });

  it("is not_installed when the python cannot be found", async () => {
    const dir = scratch();
    touch(join(dir.runtime, "entry.py"));
    writeConfig(dir, { root: dir.runtime, home: dir.home });
    const adapter = new HermesAdapter({ dataDir: dir.data, env: { PATH: "" } });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, false);
    assert.match(descriptor.unavailable_reason ?? "", /python/);
  });
});

describe("hermes gateway launch", () => {
  it("spawns python -m tui_gateway.entry with HERMES_HOME, PYTHONPATH and the workspace cwd", async () => {
    const dir = scratch();
    const python = installRuntime(dir);
    touch(join(dir.home, "config.yaml"), "x: 1\n");
    writeConfig(dir, { root: dir.runtime, home: dir.home });
    const proc = fakeGateway({ script: fixture("turn.json").script });
    const { spawn, calls } = recordingSpawn(proc);
    const adapter = new HermesAdapter({ dataDir: dir.data, env: { PATH: "C:\\Python" }, platform: "linux", spawnImpl: spawn });
    await collect(adapter.run(input({ workspace_path: dir.work })).events);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, python);
    assert.deepEqual(calls[0]!.args, ["-m", "tui_gateway.entry"]);
    assert.equal(calls[0]!.cwd, dir.work);
    assert.equal(calls[0]!.env?.["HERMES_HOME"], dir.home);
    assert.equal(calls[0]!.env?.["HERMES_NO_UPDATE_CHECK"], "1");
    assert.equal(calls[0]!.env?.["PYTHONUTF8"], "1");
    assert.equal(calls[0]!.env?.["PYTHONIOENCODING"], "utf-8");
    const pythonPath = calls[0]!.env?.["PYTHONPATH"] ?? "";
    assert.ok(pythonPath.split(delimiter).includes(join(dir.runtime, "_internal")));
    assert.ok(pythonPath.split(delimiter).includes(dir.runtime));
  });

  it("maps a turn: session, text, reasoning, tool call, tool result and usage", async () => {
    const dir = scratch();
    installRuntime(dir);
    touch(join(dir.home, "config.yaml"), "x: 1\n");
    writeConfig(dir, { root: dir.runtime, home: dir.home });
    const proc = fakeGateway({ script: fixture("turn.json").script });
    const adapter = new HermesAdapter({
      dataDir: dir.data,
      platform: "linux",
      spawnImpl: () => proc,
    });
    const events = await collect(adapter.run(input({ model: "m", effort: "high" })).events);
    assert.deepEqual(sentMethods(proc), ["session.create", "prompt.submit"]);
    const created = sentParams(proc, "session.create");
    assert.equal(created["model"], "m");
    assert.equal(created["reasoning_effort"], "high");
    assert.equal(sentParams(proc, "prompt.submit")["text"], "你好");
    assert.equal(sentParams(proc, "prompt.submit")["session_id"], "sid-1");

    assert.equal(events[0]!.type, "harness.session");
    assert.deepEqual(dataOf(events[0]), { harness_session_id: "sid-1" });
    const reasoning = events.find((event) => event.type === "item.reasoning.delta");
    assert.deepEqual(dataOf(reasoning), { item_id: "turn-1:reasoning:0", delta: "先看目录" });
    const text = events.find((event) => event.type === "item.text.delta");
    assert.deepEqual(dataOf(text), { item_id: "turn-1:text:0", delta: "我来查。" });
    const call = events.find((event) => event.type === "item.tool_call");
    assert.equal(dataOf(call)["call_id"], "call-1");
    assert.equal(dataOf(call)["tool"], "terminal");
    assert.deepEqual(dataOf(call)["input"], { cmd: "ls" });
    const result = events.find((event) => event.type === "item.tool_result");
    assert.equal(dataOf(result)["status"], "ok");
    assert.equal(dataOf(result)["output"], "a.txt");
    const usage = events.find((event) => event.type === "usage");
    assert.deepEqual(dataOf(usage)["usage"], {
      input_tokens: 12,
      output_tokens: 7,
      cache_read_tokens: 3,
      cache_write_tokens: 1,
      reasoning_tokens: 2,
      total_tokens: 19,
      source: "provider",
      final: true,
    });
  });

  it("resumes an existing session instead of creating one", async () => {
    const dir = scratch();
    installRuntime(dir);
    touch(join(dir.home, "config.yaml"), "x: 1\n");
    writeConfig(dir, { root: dir.runtime, home: dir.home });
    const proc = fakeGateway({ script: fixture("resume.json").script });
    const adapter = new HermesAdapter({ dataDir: dir.data, platform: "linux", spawnImpl: () => proc });
    const events = await collect(adapter.run(input({ harness_session_id: "stored-9" })).events);
    assert.deepEqual(sentMethods(proc), ["session.resume", "prompt.submit"]);
    assert.equal(sentParams(proc, "session.resume")["session_id"], "stored-9");
    assert.deepEqual(dataOf(events[0]), { harness_session_id: "sid-live" });
    assert.equal(sentParams(proc, "prompt.submit")["session_id"], "sid-live");
    assert.equal(events.find((event) => event.type === "item.text.delta") && true, true);
  });

  it("counts unknown notifications in diagnostics instead of dropping them silently", async () => {
    const dir = scratch();
    installRuntime(dir);
    touch(join(dir.home, "config.yaml"), "x: 1\n");
    writeConfig(dir, { root: dir.runtime, home: dir.home });
    const proc = fakeGateway({ script: fixture("unknown.json").script });
    const adapter = new HermesAdapter({ dataDir: dir.data, platform: "linux", spawnImpl: () => proc });
    const events = await collect(adapter.run(input()).events);
    assert.deepEqual(
      events.map((event) => event.type),
      ["harness.session", "item.text.delta", "adapter.unknown_event", "adapter.warning"],
    );
  });
});

describe("hermes failures", () => {
  function ready(dir: ReturnType<typeof scratch>): void {
    installRuntime(dir);
    touch(join(dir.home, "config.yaml"), "x: 1\n");
    writeConfig(dir, { root: dir.runtime, home: dir.home });
  }

  it("emits earlier events then throws on an error notification and redacts secrets", async () => {
    const dir = scratch();
    ready(dir);
    const proc = fakeGateway({ script: fixture("fail.json").script });
    const adapter = new HermesAdapter({ dataDir: dir.data, platform: "linux", spawnImpl: () => proc });
    const events: AdapterEvent[] = [];
    await assert.rejects(
      (async () => {
        for await (const event of adapter.run(input()).events) events.push(event);
      })(),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
        assert.match(error.message, /供应商拒绝/);
        assert.equal(error.message.includes("sk-"), false);
        assert.match(error.message, /\*\*\*/);
        return true;
      },
    );
    assert.ok(events.some((event) => event.type === "item.text.delta"));
  });

  it("treats message.complete status=error as a failure", async () => {
    const dir = scratch();
    ready(dir);
    const proc = fakeGateway({ script: fixture("fail-status.json").script });
    const adapter = new HermesAdapter({ dataDir: dir.data, platform: "linux", spawnImpl: () => proc });
    await assert.rejects(collect(adapter.run(input()).events), (error: unknown) => {
      assert.ok(error instanceof NxcError);
      assert.equal(error.code, ERROR_CODES.HARNESS_QUOTA_EXHAUSTED);
      assert.match(error.message, /额度用完/);
      return true;
    });
  });

  it("redacts a non-zero exit's stderr", async () => {
    const dir = scratch();
    ready(dir);
    const proc = fakeGateway({
      script: [{ method: "session.create", result: { session_id: "sid-1" } }],
      stderr: "boom sk-supersecretkey and " + "ab".repeat(16),
      exitCode: 2,
    });
    const adapter = new HermesAdapter({ dataDir: dir.data, platform: "linux", spawnImpl: () => proc });
    await assert.rejects(collect(adapter.run(input()).events), (error: unknown) => {
      assert.ok(error instanceof NxcError);
      assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
      assert.match(error.message, /退出码 2/);
      assert.equal(error.message.includes("sk-"), false);
      assert.equal(/[a-f0-9]{32}/i.test(error.message), false);
      return true;
    });
  });

  it("maps a spawn ENOENT to not installed", async () => {
    const dir = scratch();
    ready(dir);
    const missing = Object.assign(new Error("spawn python ENOENT"), { code: "ENOENT" });
    const adapter = new HermesAdapter({
      dataDir: dir.data,
      spawnImpl: () => {
        throw missing;
      },
    });
    await assert.rejects(collect(adapter.run(input()).events), (error: unknown) => {
      assert.ok(error instanceof NxcError);
      assert.equal(error.code, ERROR_CODES.HARNESS_NOT_INSTALLED);
      return true;
    });
  });

  it("does not spawn when a permission mode is set", async () => {
    const dir = scratch();
    ready(dir);
    let spawned = 0;
    const adapter = new HermesAdapter({
      dataDir: dir.data,
      spawnImpl: () => {
        spawned += 1;
        throw new Error("不应启动");
      },
    });
    await assert.rejects(collect(adapter.run(input({ permission_mode: "auto" })).events), (error: unknown) => {
      assert.ok(error instanceof NxcError);
      assert.equal(error.code, ERROR_CODES.HARNESS_NOT_SUPPORTED);
      assert.match(error.message, /权限模式/);
      return true;
    });
    assert.equal(spawned, 0);
  });

  it("refuses to run when not configured", async () => {
    const dir = scratch();
    installRuntime(dir);
    writeConfig(dir, { root: dir.runtime, home: dir.home });
    let spawned = 0;
    const adapter = new HermesAdapter({
      dataDir: dir.data,
      spawnImpl: () => {
        spawned += 1;
        throw new Error("不应启动");
      },
    });
    await assert.rejects(collect(adapter.run(input()).events), (error: unknown) => {
      assert.ok(error instanceof NxcError);
      assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
      assert.match(error.message, /config\.yaml/);
      return true;
    });
    assert.equal(spawned, 0);
  });

  it("refuses to run when not installed", async () => {
    const dir = scratch();
    const adapter = new HermesAdapter({ dataDir: dir.data, env: {} });
    await assert.rejects(collect(adapter.run(input()).events), (error: unknown) => {
      assert.ok(error instanceof NxcError);
      assert.equal(error.code, ERROR_CODES.HARNESS_NOT_INSTALLED);
      return true;
    });
  });
});

describe("hermes cancel", () => {
  it("sends session.interrupt and kills the hung process", async () => {
    const dir = scratch();
    installRuntime(dir);
    touch(join(dir.home, "config.yaml"), "x: 1\n");
    writeConfig(dir, { root: dir.runtime, home: dir.home });
    const proc = fakeGateway({
      script: [{ method: "session.create", result: { session_id: "sid-1" } }],
      hangOn: "prompt.submit",
      exitOnInterrupt: true,
    });
    const adapter = new HermesAdapter({ dataDir: dir.data, platform: "linux", spawnImpl: () => proc });
    const controller = new AbortController();
    const running = adapter.run(input({ signal: controller.signal }));
    const seen: string[] = [];
    const done = (async () => {
      for await (const event of running.events) seen.push(event.type);
    })();
    const deadline = Date.now() + 3000;
    while (!sentMethods(proc).includes("prompt.submit")) {
      if (Date.now() > deadline) throw new Error("没等到 prompt.submit");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    controller.abort();
    await assert.rejects(done, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "AbortError");
      return true;
    });
    assert.ok(sentMethods(proc).includes("session.interrupt"));
    assert.equal(proc.killed, true);
    assert.ok(seen.includes("harness.session"));
  });
});

describe("hermes chat channel", () => {
  it("parses the probed stream-json result and keeps the prompt in a restricted file", async () => {
    const dir = scratch();
    const python = installRuntime(dir);
    touch(join(dir.home, "config.yaml"), "x: 1\n");
    writeConfig(dir, { root: dir.runtime, home: dir.home, channel: "chat" });
    // 形状来自 A2 实测（docs/evidence/a2-probes）：system/init 后接
    // 带 session_id/exit_code/text/tokens/error 的 result。
    const stdout =
      JSON.stringify({ type: "system", subtype: "init", session_id: "h-1" }) + "\n" +
      JSON.stringify({ type: "result", session_id: "h-1", exit_code: 0, text: "查完了。", tokens: { input: 10, output: 4, total: 14, cache_read: 2, cache_write: 0 }, error: null }) + "\n";
    const proc = fakeChat(stdout);
    const { spawn, calls } = recordingSpawn(proc);
    const adapter = new HermesAdapter({ dataDir: dir.data, platform: "linux", spawnImpl: spawn });
    const events = await collect(adapter.run(input({ model: "m" })).events);
    assert.deepEqual(calls[0]!.args.slice(0, 4), [join(dir.runtime, "entry.py"), "chat", "--oneshot", "--query-file"]);
    assert.equal(calls[0]!.args.includes("你好"), false);
    assert.equal(calls[0]!.args[calls[0]!.args.indexOf("--format") + 1], "stream-json");
    assert.equal(calls[0]!.command, python);
    assert.equal(calls[0]!.env?.["HERMES_HOME"], dir.home);
    assert.deepEqual(events.map((event) => event.type), ["harness.session", "usage", "item.text.delta"]);
    assert.deepEqual(dataOf(events[2]), { item_id: "turn-1:text:0", delta: "查完了。" });
  });

  it("redacts a non-zero chat exit", async () => {
    const dir = scratch();
    installRuntime(dir);
    touch(join(dir.home, "config.yaml"), "x: 1\n");
    writeConfig(dir, { root: dir.runtime, home: dir.home, channel: "chat" });
    const proc = fakeChat("", { exitCode: 1, stderr: "nope sk-supersecretkey" });
    const adapter = new HermesAdapter({ dataDir: dir.data, platform: "linux", spawnImpl: () => proc });
    await assert.rejects(collect(adapter.run(input()).events), (error: unknown) => {
      assert.ok(error instanceof NxcError);
      assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
      assert.match(error.message, /退出码 1/);
      assert.equal(error.message.includes("sk-"), false);
      return true;
    });
  });
});

describe("hermes through the app", () => {
  function appAdapter(script: ReturnType<typeof fixture>["script"], exitCode = 0): HermesAdapter {
    const dir = scratch();
    installRuntime(dir);
    touch(join(dir.home, "config.yaml"), "x: 1\n");
    writeConfig(dir, { root: dir.runtime, home: dir.home });
    return new HermesAdapter({
      dataDir: dir.data,
      platform: "linux",
      spawnImpl: () => fakeGateway({ script, exitCode }),
    });
  }

  it("runs a message to turn.completed succeeded", async () => {
    const app = await boot([appAdapter(fixture("turn.json").script)]);
    apps.push(app);
    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "hermes", title: "夹具" } });
    assert.equal(created.status, 201);
    const session = sessionOf(created.json);
    const sent = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "你好" } });
    assert.equal(sent.status, 202);
    const done = await waitTerminal(app, session.id);
    assert.equal(done.status, "idle");
    const page = await api(app, "GET", `/api/v1/events?session_id=${session.id}&limit=100`);
    const events = (page.json as { events: { type: string; data: Record<string, unknown> }[] }).events;
    const types = events.map((event) => event.type);
    assert.ok(types.includes("harness.session"));
    assert.ok(types.includes("item.text.delta"));
    assert.ok(types.includes("item.reasoning.delta"));
    assert.ok(types.includes("item.tool_call"));
    assert.ok(types.includes("usage"));
    const completed = events.find((event) => event.type === "turn.completed");
    assert.equal((completed!.data as { status: string }).status, "succeeded");
  });

  it("marks the turn failed on an error fixture and stays up", async () => {
    const app = await boot([appAdapter(fixture("fail.json").script, 1)]);
    apps.push(app);
    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "hermes" } });
    const session = sessionOf(created.json);
    const sent = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "失败一次" } });
    assert.equal(sent.status, 202);
    const done = await waitTerminal(app, session.id);
    assert.equal(done.status, "error");
    const page = await api(app, "GET", `/api/v1/events?session_id=${session.id}&limit=100`);
    const events = (page.json as { events: { type: string; data: { status?: string; error?: { message?: string } } }[] })
      .events;
    const completed = events.find((event) => event.type === "turn.completed");
    assert.equal(completed!.data.status, "failed");
    assert.equal((completed!.data.error?.message ?? "").includes("sk-"), false);
    const health = await api(app, "GET", "/api/v1/health");
    assert.equal(health.status, 200);
  });

  it("lists eight harnesses including hermes from the default registry", async () => {
    const app = await boot();
    apps.push(app);
    const res = await api(app, "GET", "/api/v1/harnesses");
    const harnesses = (
      res.json as { harnesses: { id: string; availability: string; version: string | null; unavailable_reason: string | null }[] }
    ).harnesses;
    assert.deepEqual(
      harnesses.map((item) => item.id),
      ["mock", "cc-haha", "dsh", "mcode", "antigravity", "claude-code", "codex", "hermes"],
    );
    const hermes = harnesses.find((item) => item.id === "hermes")!;
    // 这台机器可能真装了 Hermes；注册表要列出它，但不能报 ready。
    assert.ok(["not_installed", "not_configured", "unverified"].includes(hermes.availability));
    assert.match(hermes.unavailable_reason ?? "", /Hermes/);
  });

  it("解析覆盖 HERMES_HOME 的官方 shell shim，保住托管隔离并链接依赖", () => {
    const dir = scratch();
    const fakeHome = join(dir.root, "user-home");
    const installHome = join(fakeHome, ".hermes-qingning");
    const py = join(installHome, "tools", "python-3.14.9-linux-x64", "bin", "python3");
    const entry = join(installHome, "hermes-agent", "hermes");
    const shim = join(fakeHome, ".local", "bin", "hermes");
    mkdirSync(join(installHome, "installs"), { recursive: true });
    touch(py, "#!/bin/sh\n");
    touch(entry, "# hermes\n");
    touch(
      shim,
      '#!/bin/sh\nexport HERMES_HOME="$HOME/.hermes-qingning"\nexec "$HOME/.hermes-qingning/tools/python-3.14.9-linux-x64/bin/python3" "$HOME/.hermes-qingning/hermes-agent/hermes" "$@"\n',
    );
    const resolved = resolveHermesShim(shim, fakeHome);
    assert.deepEqual(resolved, { command: py, prefix: [entry] });
    assert.equal(findHermesInstallHome(shim, fakeHome), installHome);
    // 即使传入的 homeDir 不同（如临时目录/重定向 HOME），也能从 ~/.local/bin 路径反推安装根
    assert.deepEqual(resolveHermesShim(shim, join(dir.root, "other-home")), { command: py, prefix: [entry] });
    assert.equal(findHermesInstallHome(shim, join(dir.root, "other-home")), installHome);
  });

  it("官方 shim 模式下 chat 直接拉起真实 python+entry 并保留托管 HERMES_HOME", async () => {
    const dir = scratch();
    const fakeHome = join(dir.root, "user-home");
    const installHome = join(fakeHome, ".hermes-qingning");
    const py = join(installHome, "tools", "python-3.14.9-linux-x64", "bin", "python3");
    const entry = join(installHome, "hermes-agent", "hermes");
    const shim = join(fakeHome, ".local", "bin", "hermes");
    mkdirSync(join(installHome, "installs"), { recursive: true });
    touch(py, "#!/bin/sh\n");
    touch(entry, "# hermes\n");
    touch(
      shim,
      '#!/bin/sh\nexport HERMES_HOME="$HOME/.hermes-qingning"\nexec "$HOME/.hermes-qingning/tools/python-3.14.9-linux-x64/bin/python3" "$HOME/.hermes-qingning/hermes-agent/hermes" "$@"\n',
    );
    touch(join(dir.home, "config.yaml"), "providers:\n  p1:\n    base_url: http://127.0.0.1:9/v1\n");
    writeConfig(dir, { exe: shim, home: dir.home });
    let captured: { cmd: string; args: readonly string[]; hermesHome: string | undefined } | null = null;
    const adapter = new HermesAdapter({
      dataDir: dir.data,
      homeDir: fakeHome,
      spawnImpl: (cmd, args, opts) => {
        captured = { cmd, args, hermesHome: opts.env?.["HERMES_HOME"] };
        return fakeChat(`${JSON.stringify({ type: "result", session_id: "s1", exit_code: 0, text: "OK" })}\n`);
      },
    });
    const events = await collect(adapter.run(input({ workspace_path: dir.work })).events);
    assert.ok(events.some((e) => e.type === "item.text.delta" && dataOf(e)["delta"] === "OK"));
    assert.equal(captured!.cmd, py);
    assert.equal(captured!.args[0], entry);
    assert.equal(captured!.args[1], "chat");
    assert.equal(captured!.hermesHome, dir.home);
  });

  it("expandHomeToken 按目标平台规范化 $HOME 展开路径，消除 Windows 正反斜杠混写", () => {
    const winHome = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\hermes-XXXX\\user-home";
    assert.equal(
      expandHomeToken("$HOME/.hermes-qingning/tools/python-3.14.9-linux-x64/bin/python3", winHome, "win32"),
      "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\hermes-XXXX\\user-home\\.hermes-qingning\\tools\\python-3.14.9-linux-x64\\bin\\python3",
    );
    assert.equal(
      expandHomeToken("${HOME}/.hermes-qingning/hermes-agent/hermes", `${winHome}\\`, "win32"),
      "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\hermes-XXXX\\user-home\\.hermes-qingning\\hermes-agent\\hermes",
    );
    // homeDir 含 $ 时不应触发 String.replace 的特殊替换模式。
    assert.equal(
      expandHomeToken("$HOME/.hermes/bin/python3.exe", "C:\\Users\\a$b\\home", "win32"),
      "C:\\Users\\a$b\\home\\.hermes\\bin\\python3.exe",
    );
    // 已有混写分隔符的 Windows 绝对路径也要归一。
    assert.equal(
      expandHomeToken("C:\\Users\\demo/.hermes/tools/python-3.14.9/bin/python3.exe", "", "win32"),
      "C:\\Users\\demo\\.hermes\\tools\\python-3.14.9\\bin\\python3.exe",
    );
    // Linux 语义保持 POSIX 路径，不破坏含反斜杠的合法文件名。
    assert.equal(
      expandHomeToken("$HOME/.hermes-qingning/tools/python-3.14.9-linux-x64/bin/python3", "/home/demo", "linux"),
      "/home/demo/.hermes-qingning/tools/python-3.14.9-linux-x64/bin/python3",
    );
    assert.equal(
      expandHomeToken("$HOME/dir\\name/python3", "/home/demo", "linux"),
      "/home/demo/dir\\name/python3",
    );
  });
});

function fakeChat(
  text: string,
  options: { exitCode?: number; stderr?: string } = {},
): HermesSpawned & { killed: boolean; sent: string[] } {
  const stdout = new Readable({ read() {} });
  const stderr = new Readable({ read() {} });
  const emitter = new EventEmitter();
  const proc: HermesSpawned & { killed: boolean; sent: string[] } = {
    stdin: new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
    stdout,
    stderr,
    pid: 4749,
    killed: false,
    sent: [],
    kill() {
      proc.killed = true;
      queueMicrotask(() => emitter.emit("exit", null, "SIGKILL"));
      return true;
    },
    once(event: "error" | "exit", listener: (...args: never[]) => void) {
      emitter.once(event, listener as (...args: unknown[]) => void);
      return proc;
    },
  };
  queueMicrotask(() => {
    if (text !== "") stdout.push(text);
    stdout.push(null);
    if (options.stderr) stderr.push(options.stderr);
    stderr.push(null);
    emitter.emit("exit", options.exitCode ?? 0, null);
  });
  return proc;
}

async function waitTerminal(app: TestApp, id: string): Promise<{ status: string }> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const res = await api(app, "GET", `/api/v1/sessions/${id}`);
    const session = sessionOf(res.json);
    if (session.status !== "running") return session;
    if (Date.now() > deadline) throw new Error("轮次没结束");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
