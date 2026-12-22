import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES, NxcError, type AdapterEvent, type AdapterRunInput, type Usage } from "@nexuscore/contracts";
import { CodexAdapter, fakeAppServer, type CodexSpawnImpl } from "../src/adapters/codex.js";
import { slotHome, slotRoot, writeSlots, type SlotRecord } from "../src/install/slots.js";
import { api, boot, sessionOf, type TestApp } from "./support.js";

const fixtureDir = join(import.meta.dirname, "..", "..", "test", "fixtures", "codex");
const apps: TestApp[] = [];

after(async () => {
  for (const app of apps) await app.close();
});

function scratch(): { root: string; home: string; data: string; bin: string; work: string } {
  const root = mkdtempSync(join(tmpdir(), "codex-"));
  const home = join(root, "home");
  const data = join(root, "data");
  const bin = join(root, "bin");
  const work = join(root, "work");
  for (const dir of [home, data, bin, work]) mkdirSync(dir, { recursive: true });
  return { root, home, data, bin, work };
}

function touch(path: string, body = "x"): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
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

function fixture(name: string): { notes: Record<string, unknown>[] } {
  return JSON.parse(readFileSync(join(fixtureDir, name), "utf8")) as { notes: Record<string, unknown>[] };
}

function recordingSpawn(proc: ReturnType<typeof fakeAppServer> | Error): {
  spawn: CodexSpawnImpl;
  calls: {
    command: string;
    args: readonly string[];
    cwd: unknown;
    env: NodeJS.ProcessEnv | undefined;
    verbatim: unknown;
    detached: unknown;
  }[];
} {
  const calls: {
    command: string;
    args: readonly string[];
    cwd: unknown;
    env: NodeJS.ProcessEnv | undefined;
    verbatim: unknown;
    detached: unknown;
  }[] = [];
  const spawn: CodexSpawnImpl = (command, args, options) => {
    calls.push({
      command,
      args,
      cwd: options.cwd,
      env: options.env as NodeJS.ProcessEnv | undefined,
      verbatim: options.windowsVerbatimArguments,
      detached: options.detached,
    });
    if (proc instanceof Error) throw proc;
    return proc;
  };
  return { spawn, calls };
}

/** 只记录我们关心的 spawn 选项，避免在用例里引入 child_process 类型。 */
type SpawnOptionsLike = { detached: unknown };

function sentMethods(proc: { sent: string[] }): string[] {
  return proc.sent
    .map((line) => JSON.parse(line) as { method?: string })
    .filter((message) => message.method)
    .map((message) => message.method!);
}

describe("codex describe", () => {
  it("is not_installed without a package or exe and never spawns", async () => {
    const dir = scratch();
    let spawned = 0;
    const adapter = new CodexAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: "",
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
    assert.match(descriptor.unavailable_reason ?? "", /没找到 Codex/);
    assert.deepEqual(descriptor.models, []);
    assert.equal(descriptor.capabilities.streaming, true);
    assert.equal(descriptor.capabilities.resume, true);
    assert.equal(descriptor.capabilities.models, true); // A5：吃模型参数，目录空也能手填
    assert.deepEqual(descriptor.capabilities.efforts, ["low", "medium", "high", "xhigh", "max"]); // A5 补 max
    assert.deepEqual(descriptor.capabilities.permission_modes, [
      "read-only",
      "workspace-write",
      "danger-full-access",
    ]);
  });

  it("is ready when config.exe exists and auth.json is non-empty", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    const codexHome = join(dir.root, "codex-home");
    touch(exe, "exe");
    touch(join(codexHome, "auth.json"), "{}");
    touch(join(dir.data, "harness", "codex", "config.json"), JSON.stringify({ exe, codex_home: codexHome }));
    const adapter = new CodexAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: "", env: {} });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, null);
    assert.equal(descriptor.auth_state, "configured");
    assert.equal(descriptor.availability, "unverified");
    assert.equal(descriptor.unavailable_reason, null);
  });

  it("reads the version from a fake npm package without spawning", async () => {
    const dir = scratch();
    const pkg = join(dir.root, "npm", "node_modules", "@openai", "codex");
    touch(join(pkg, "package.json"), JSON.stringify({ name: "@openai/codex", version: "9.9.9" }));
    touch(join(pkg, "bin", "codex.js"), "js");
    const adapter = new CodexAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: "",
      env: { APPDATA: join(dir.root) },
      platform: "win32", // A10：APPDATA 是 Windows 布局，POSIX 走 lib/node_modules
    });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, "9.9.9");
    assert.equal(descriptor.availability, "not_configured");
  });

  it("is not_configured when the exe exists but auth.json is missing", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    touch(exe);
    const adapter = new CodexAdapter({ homeDir: dir.home, dataDir: dir.data, exePath: exe, envPath: "" });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.availability, "not_configured");
    assert.equal(descriptor.auth_state, "missing");
  });

  it("does not fall back when config.exe points at a missing file", async () => {
    const dir = scratch();
    touch(join(dir.bin, "codex.exe"));
    touch(
      join(dir.data, "harness", "codex", "config.json"),
      JSON.stringify({ exe: join(dir.root, "missing", "codex.exe") }),
    );
    const adapter = new CodexAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: dir.bin,
      env: {},
      platform: "win32",
    });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, false);
    assert.equal(descriptor.availability, "not_installed");
  });
});

describe("codex launch", () => {
  it("spawns the exe with app-server, the workspace cwd and CODEX_HOME", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    const codexHome = join(dir.root, "codex-home");
    touch(exe);
    const proc = fakeAppServer({ notifications: fixture("turn.json").notes });
    const { spawn, calls } = recordingSpawn(proc);
    const adapter = new CodexAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      exePath: exe,
      codexHome,
      platform: "linux",
      spawnImpl: spawn,
    });
    await collect(adapter.run(input({ workspace_path: dir.work })).events);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, exe);
    assert.deepEqual(calls[0]!.args, ["app-server"]);
    assert.equal(calls[0]!.cwd, dir.work);
    assert.equal(calls[0]!.env?.["CODEX_HOME"], codexHome);
    // POSIX 下 app-server 必须是独立进程组组长，取消时才能整组终止。
    assert.equal(calls[0]!.detached, true);
  });

  it("wraps a .cmd entry in cmd.exe", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "codex.cmd");
    touch(exe);
    const proc = fakeAppServer({ notifications: fixture("turn.json").notes });
    const { spawn, calls } = recordingSpawn(proc);
    const adapter = new CodexAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      exePath: exe,
      platform: "win32",
      spawnImpl: spawn,
    });
    await collect(adapter.run(input({ workspace_path: dir.work })).events);
    assert.equal(calls[0]!.command, process.env["ComSpec"] ?? "cmd.exe");
    assert.deepEqual(calls[0]!.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.match(calls[0]!.args[3] ?? "", /codex\.cmd(\^"|\s)+"app-server"|codex\.cmd app-server/);
    assert.equal(calls[0]!.verbatim, true);
    // win32 保持现状：不建独立进程组，终止仍走 taskkill /T。
    assert.notEqual(calls[0]!.detached, true);
  });

  it("launches node plus codex.js when the package has no native exe", async () => {
    const dir = scratch();
    const pkg = join(dir.root, "prefix", "node_modules", "@openai", "codex");
    touch(join(pkg, "package.json"), JSON.stringify({ version: "1.2.3" }));
    const script = join(pkg, "bin", "codex.js");
    touch(script, "js");
    const proc = fakeAppServer({ notifications: fixture("turn.json").notes });
    const { spawn, calls } = recordingSpawn(proc);
    const adapter = new CodexAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: "",
      env: { NPM_CONFIG_PREFIX: join(dir.root, "prefix") },
      platform: "linux",
      nodePath: "node-test",
      spawnImpl: spawn,
    });
    await collect(adapter.run(input({ workspace_path: dir.work })).events);
    assert.equal(calls[0]!.command, "node-test");
    assert.deepEqual(calls[0]!.args, [script, "app-server"]);
  });

  it("refuses a permission mode without spawning", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    touch(exe);
    const { spawn, calls } = recordingSpawn(fakeAppServer({}));
    const adapter = new CodexAdapter({ dataDir: dir.data, exePath: exe, spawnImpl: spawn });
    await assert.rejects(
      () => collect(adapter.run(input({ permission_mode: "acceptEdits", workspace_path: dir.work })).events),
      (error: unknown) => error instanceof NxcError && error.code === ERROR_CODES.HARNESS_NOT_SUPPORTED,
    );
    assert.equal(calls.length, 0);
  });
});

describe("codex handshake", () => {
  it("does initialize, thread/start, turn/start and emits harness.session", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    touch(exe);
    const proc = fakeAppServer({ notifications: fixture("turn.json").notes, threadId: "thread-9" });
    const adapter = new CodexAdapter({ dataDir: dir.data, exePath: exe, platform: "linux", spawnImpl: () => proc });
    const events = await collect(
      adapter.run(input({ workspace_path: dir.work, model: "gpt-5", effort: "high" })).events,
    );
    assert.deepEqual(sentMethods(proc).slice(0, 4), ["initialize", "initialized", "thread/start", "turn/start"]);
    const turn = JSON.parse(proc.sent.find((line) => line.includes("turn/start"))!) as {
      params: Record<string, unknown>;
    };
    assert.equal(turn.params["threadId"], "thread-9");
    assert.equal(turn.params["model"], "gpt-5");
    assert.equal(turn.params["effort"], "high");
    assert.equal(turn.params["model_reasoning_effort"], undefined);
    assert.equal(turn.params["cwd"], dir.work);
    const start = JSON.parse(proc.sent.find((line) => line.includes("thread/start"))!) as {
      params: Record<string, unknown>;
    };
    assert.equal(start.params["cwd"], dir.work);
    // A7（BUG-A7-1）：裸调用没给解析好的权限就只读，不再默认能写能跑。
    assert.equal(start.params["sandbox"], "read-only");
    assert.equal(start.params["approvalPolicy"], "never");
    const session = events.find((event) => event.type === "harness.session");
    assert.equal(dataOf(session)["harness_session_id"], "thread-9");
  });

  it("resumes with thread/resume when a harness session id is present", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    touch(exe);
    const proc = fakeAppServer({ notifications: fixture("turn.json").notes, threadId: "thread-old" });
    const adapter = new CodexAdapter({ dataDir: dir.data, exePath: exe, platform: "linux", spawnImpl: () => proc });
    await collect(adapter.run(input({ workspace_path: dir.work, harness_session_id: "thread-old" })).events);
    assert.ok(sentMethods(proc).includes("thread/resume"));
    assert.equal(sentMethods(proc).includes("thread/start"), false);
    const resume = JSON.parse(proc.sent.find((line) => line.includes("thread/resume"))!) as {
      params: Record<string, unknown>;
    };
    assert.equal(resume.params["threadId"], "thread-old");
    assert.equal(resume.params["sandbox"], "read-only");
    assert.equal(resume.params["approvalPolicy"], "never");
  });

  it("maps permission modes onto the codex sandbox field", async () => {
    for (const [mode, expected] of [
      ["read-only", "read-only"],
      ["danger-full-access", "danger-full-access"],
      [null, "read-only"],
    ] as const) {
      const dir = scratch();
      const exe = join(dir.bin, "codex.exe");
      touch(exe);
      const proc = fakeAppServer({ notifications: fixture("turn.json").notes });
      const adapter = new CodexAdapter({ dataDir: dir.data, exePath: exe, platform: "linux", spawnImpl: () => proc });
      await collect(adapter.run(input({ workspace_path: dir.work, permission_mode: mode })).events);
      const start = JSON.parse(proc.sent.find((line) => line.includes("thread/start"))!) as {
        params: Record<string, unknown>;
      };
      assert.equal(start.params["sandbox"], expected);
      assert.equal(start.params["approvalPolicy"], "never");
    }
  });

  it("survives a long silence after turn/start", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    touch(exe);
    const proc = fakeAppServer({ notifications: fixture("turn.json").notes, gapMs: 150 });
    const adapter = new CodexAdapter({
      dataDir: dir.data,
      exePath: exe,
      platform: "linux",
      spawnImpl: () => proc,
      rpcTimeoutMs: 25,
    });
    const events = await collect(adapter.run(input({ workspace_path: dir.work })).events);
    const texts = events.filter((event) => event.type === "item.text.delta");
    assert.deepEqual(
      texts.map((event) => dataOf(event)["delta"]),
      ["你好", "，世界"],
    );
    assert.equal(events.some((event) => event.type === "adapter.warning"), false);
  });
});

describe("codex events", () => {
  function runFixture(name: string, exitCode = 0): Promise<{ events: AdapterEvent[]; proc: ReturnType<typeof fakeAppServer> }> {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    touch(exe);
    const proc = fakeAppServer({ notifications: fixture(name).notes, exitCode });
    const adapter = new CodexAdapter({ dataDir: dir.data, exePath: exe, platform: "linux", spawnImpl: () => proc });
    return collect(adapter.run(input({ workspace_path: dir.work })).events).then((events) => ({ events, proc }));
  }

  it("maps text, reasoning, a tool pair and usage", async () => {
    const { events } = await runFixture("turn.json");
    const texts = events.filter((event) => event.type === "item.text.delta");
    assert.deepEqual(
      texts.map((event) => dataOf(event)["delta"]),
      ["你好", "，世界"],
    );
    assert.equal(dataOf(texts[0])["item_id"], "turn-1:text:0");
    const reasoning = events.filter((event) => event.type === "item.reasoning.delta");
    assert.equal(dataOf(reasoning[0])["delta"], "先想一下");
    const call = events.find((event) => event.type === "item.tool_call");
    assert.equal(dataOf(call)["call_id"], "call-1");
    assert.equal(dataOf(call)["tool"], "exec_command");
    assert.equal(dataOf(call)["item_id"], "turn-1:tool:call-1");
    const result = events.find((event) => event.type === "item.tool_result");
    assert.equal(dataOf(result)["status"], "ok");
    assert.equal(dataOf(result)["output"], "a.txt");
    const usage = dataOf(events.find((event) => event.type === "usage"))["usage"] as Usage;
    assert.equal(usage.input_tokens, 11);
    assert.equal(usage.output_tokens, 7);
    assert.equal(usage.cache_read_tokens, 3);
    assert.equal(usage.cache_write_tokens, null);
    assert.equal(usage.reasoning_tokens, 2);
    assert.equal(usage.total_tokens, 23);
    assert.equal(usage.source, "provider");
    assert.equal(usage.final, false); // 累计快照，取最新不求和
  });

  it("fails the turn but keeps the events emitted before the failure", async () => {
    await assert.rejects(
      () => runFixture("fail.json", 1),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
        assert.match(error.message, /上游挂了/);
        return true;
      },
    );
  });

  it("redacts secrets from a non-zero exit", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    touch(exe);
    const secret = `sk-${"a".repeat(20)}`;
    const proc = fakeAppServer({ notifications: [], stderr: `失败 ${secret}\n`, exitCode: 1 });
    const adapter = new CodexAdapter({ dataDir: dir.data, exePath: exe, platform: "linux", spawnImpl: () => proc });
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: dir.work })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
        assert.match(error.message, /退出码 1/);
        assert.equal(error.message.includes(secret), false);
        assert.match(error.message, /\*\*\*/);
        return true;
      },
    );
  });

  it("fails when the process exits without a terminal turn event", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    touch(exe);
    const proc = fakeAppServer({ notifications: [], exitCode: 0 });
    const adapter = new CodexAdapter({ dataDir: dir.data, exePath: exe, platform: "linux", spawnImpl: () => proc });
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: dir.work })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_PROTOCOL_MISMATCH);
        assert.match(error.message, /退出码 0/);
        return true;
      },
    );
  });

  it("declines an approval request and warns instead of crashing", async () => {
    const { events, proc } = await runFixture("approval.json");
    const reply = proc.sent.map((line) => JSON.parse(line) as { id?: number; result?: { decision?: string } });
    const decision = reply.find((message) => message.id === 77);
    assert.equal(decision?.result?.decision, "decline");
    const warning = events.find((event) => event.type === "adapter.warning");
    assert.equal(dataOf(warning)["code"], "NXC-HARNESS-APPROVAL_DENIED");
    assert.ok(events.some((event) => event.type === "item.text.delta"));
  });
});

describe("codex dedupe", () => {
  async function runNotes(notes: Record<string, unknown>[]): Promise<AdapterEvent[]> {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    touch(exe);
    const proc = fakeAppServer({ notifications: notes });
    const adapter = new CodexAdapter({ dataDir: dir.data, exePath: exe, platform: "linux", spawnImpl: () => proc });
    return collect(adapter.run(input({ workspace_path: dir.work })).events);
  }

  const completed = (item: Record<string, unknown>): Record<string, unknown> => ({
    method: "item/completed",
    params: { item, threadId: "thread-1", turnId: "turn-1" },
  });
  const turnCompleted: Record<string, unknown> = {
    method: "turn/completed",
    params: { threadId: "thread-1", turnId: "turn-1", status: "completed" },
  };
  const textOf = (events: AdapterEvent[]): string =>
    events
      .filter((event) => event.type === "item.text.delta")
      .map((event) => String(dataOf(event)["delta"]))
      .join("");

  it("does not repeat the full text when deltas and item/completed carry the same item", async () => {
    const events = await runNotes([
      { method: "item/agentMessage/delta", params: { itemId: "m1", delta: "你好" } },
      { method: "item/agentMessage/delta", params: { itemId: "m1", delta: "，世界" } },
      completed({ type: "agentMessage", id: "m1", text: "你好，世界" }),
      turnCompleted,
    ]);
    assert.equal(textOf(events), "你好，世界");
    assert.equal(events.filter((event) => event.type === "item.text.delta").length, 2);
  });

  it("still emits the full text when item/completed has no deltas", async () => {
    const events = await runNotes([completed({ type: "agentMessage", id: "m2", text: "完整回复" }), turnCompleted]);
    assert.deepEqual(
      events.filter((event) => event.type === "item.text.delta").map((event) => dataOf(event)["delta"]),
      ["完整回复"],
    );
  });

  it("dedupes each agentMessage item in the same turn independently", async () => {
    const events = await runNotes([
      { method: "item/agentMessage/delta", params: { itemId: "m1", delta: "先看看" } },
      completed({ type: "agentMessage", id: "m1", text: "先看看" }),
      { method: "item/agentMessage/delta", params: { itemId: "m2", delta: "完成" } },
      completed({ type: "agentMessage", id: "m2", text: "完成" }),
      turnCompleted,
    ]);
    assert.equal(textOf(events), "先看看完成");
  });

  it("dedupes reasoning the same way", async () => {
    const events = await runNotes([
      { method: "item/reasoning/delta", params: { itemId: "r1", delta: "想" } },
      completed({ type: "reasoning", id: "r1", summary: ["想"], content: ["想"] }),
      turnCompleted,
    ]);
    const reasoning = events
      .filter((event) => event.type === "item.reasoning.delta")
      .map((event) => String(dataOf(event)["delta"]))
      .join("");
    assert.equal(reasoning, "想");
  });
});

describe("codex cancel", () => {
  it("throws AbortError and sends turn/interrupt once the turn has started", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    touch(exe);
    const proc = fakeAppServer({ hang: true });
    // 注入假 kill：POSIX 取消会向进程组发信号，测试绝不能真的 process.kill(-pid)。
    const adapter = new CodexAdapter({
      dataDir: dir.data,
      exePath: exe,
      platform: "linux",
      spawnImpl: () => proc,
      killProcess: () => {},
    });
    const run = adapter.run(input({ workspace_path: dir.work }));
    const pending = collect(run.events);
    const deadline = Date.now() + 2000;
    while (!proc.sent.some((line) => line.includes("turn/start")) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await run.cancel();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "AbortError");
      return true;
    });
    assert.ok(sentMethods(proc).includes("turn/interrupt"));
  });

  it("kills the whole POSIX process group and spawns detached", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    touch(exe);
    const proc = fakeAppServer({ hang: true });
    const kills: { pid: number; signal: NodeJS.Signals | number }[] = [];
    const spawnOptions: SpawnOptionsLike[] = [];
    const adapter = new CodexAdapter({
      dataDir: dir.data,
      exePath: exe,
      platform: "linux",
      spawnImpl: (_command, _args, options) => {
        spawnOptions.push({ detached: options.detached });
        return proc;
      },
      // 注入假 kill，绝不向系统发真实信号。
      killProcess: (pid, signal) => {
        kills.push({ pid, signal });
      },
    });
    const run = adapter.run(input({ workspace_path: dir.work }));
    const pending = collect(run.events);
    const deadline = Date.now() + 2000;
    while (!proc.sent.some((line) => line.includes("turn/start")) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await run.cancel();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "AbortError");
      return true;
    });
    assert.equal(spawnOptions.length, 1);
    assert.equal(spawnOptions[0]!.detached, true);
    assert.ok(kills.length >= 1);
    // 负 pid = 进程组：app-server 派生的命令进程一并终止。
    for (const kill of kills) assert.deepEqual(kill, { pid: -4747, signal: "SIGKILL" });
    assert.ok(sentMethods(proc).includes("turn/interrupt"));
  });

  it("keeps taskkill on win32 and never calls killProcess", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    touch(exe);
    const proc = fakeAppServer({ hang: true });
    let killCalls = 0;
    const spawnOptions: SpawnOptionsLike[] = [];
    const taskkills: { command: string; args: readonly string[] }[] = [];
    const adapter = new CodexAdapter({
      dataDir: dir.data,
      exePath: exe,
      platform: "win32",
      spawnImpl: (_command, _args, options) => {
        spawnOptions.push({ detached: options.detached });
        return proc;
      },
      killProcess: () => {
        killCalls += 1;
      },
      // 注入假 taskkill：Linux 上不真 spawn（异步 ENOENT 会拖垮整文件），
      // Windows 上也不真杀假 pid 4747，只断言命令与参数。
      taskkillSpawn: (command, args) => {
        taskkills.push({ command, args });
        return { on: () => undefined };
      },
    });
    const run = adapter.run(input({ workspace_path: dir.work }));
    const pending = collect(run.events);
    const deadline = Date.now() + 2000;
    while (!proc.sent.some((line) => line.includes("turn/start")) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await run.cancel();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "AbortError");
      return true;
    });
    assert.equal(spawnOptions.length, 1);
    assert.notEqual(spawnOptions[0]!.detached, true);
    assert.equal(killCalls, 0);
    assert.ok(taskkills.length >= 1, "win32 取消必须走 taskkill");
    for (const call of taskkills) {
      assert.deepEqual(call, { command: "taskkill", args: ["/PID", "4747", "/T", "/F"] });
    }
    assert.ok(sentMethods(proc).includes("turn/interrupt"));
  });
});

describe("codex through the app", () => {
  function appAdapter(notes: Record<string, unknown>[], exitCode = 0): CodexAdapter {
    const dir = scratch();
    const exe = join(dir.bin, "codex.exe");
    touch(exe);
    touch(join(dir.root, "codex-home", "auth.json"), "{}");
    return new CodexAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      exePath: exe,
      codexHome: join(dir.root, "codex-home"),
      platform: "linux",
      spawnImpl: () => fakeAppServer({ notifications: notes, exitCode }),
    });
  }

  it("runs a message to turn.completed succeeded", async () => {
    const app = await boot([appAdapter(fixture("turn.json").notes)]);
    apps.push(app);
    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "codex", title: "夹具" } });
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
    assert.ok(types.includes("item.tool_call"));
    assert.ok(types.includes("usage"));
    const completed = events.find((event) => event.type === "turn.completed");
    assert.equal((completed!.data as { status: string }).status, "succeeded");
  });

  it("marks the turn failed on an error fixture and stays up", async () => {
    const app = await boot([appAdapter(fixture("fail.json").notes, 1)]);
    apps.push(app);
    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "codex" } });
    const session = sessionOf(created.json);
    const sent = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "失败一次" } });
    assert.equal(sent.status, 202);
    const done = await waitTerminal(app, session.id);
    assert.equal(done.status, "error");
    const page = await api(app, "GET", `/api/v1/events?session_id=${session.id}&limit=100`);
    const events = (page.json as { events: { type: string; data: { status?: string } }[] }).events;
    const completed = events.find((event) => event.type === "turn.completed");
    assert.equal(completed!.data.status, "failed");
    const health = await api(app, "GET", "/api/v1/health");
    assert.equal(health.status, 200);
  });

  it("lists seven harnesses including codex from the default registry", async () => {
    const app = await boot();
    apps.push(app);
    const res = await api(app, "GET", "/api/v1/harnesses");
    const harnesses = (
      res.json as { harnesses: { id: string; availability: string; version: string | null; auth_state: string }[] }
    ).harnesses;
    assert.deepEqual(
      harnesses.map((item) => item.id),
      ["mock", "cc-haha", "dsh", "mcode", "antigravity", "claude-code", "codex", "hermes"],
    );
    const codex = harnesses.find((item) => item.id === "codex")!;
    assert.ok(["unverified", "not_configured", "not_installed"].includes(codex.availability));
    if (codex.availability === "unverified") {
      assert.equal(codex.version, "0.177.4");
      assert.equal(codex.auth_state, "configured");
    }
  });
});

describe("codex slots", () => {
  function makeSlot(
    dir: { data: string },
    id: string,
    version: string,
    broken = false,
  ): { record: SlotRecord; script: string } {
    const root = slotRoot(dir.data, "codex", id);
    const pkg = join(root, "node_modules", "@openai", "codex");
    touch(
      join(pkg, "package.json"),
      JSON.stringify({ name: "@openai/codex", version, bin: { codex: "./bin/codex.js" } }),
    );
    const script = join(pkg, "bin", "codex.js");
    if (!broken) touch(script, "js");
    return {
      record: { id, root, home: slotHome(dir.data, "codex", id), defaultProfile: "", version },
      script,
    };
  }

  it("describes a slot install as ready with the package version", async () => {
    const dir = scratch();
    const slot = makeSlot(dir, "codex-1.4.0", "1.4.0");
    writeSlots(dir.data, "codex", [slot.record]);
    touch(join(dir.home, ".codex", "auth.json"), "{}");
    const adapter = new CodexAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: "", env: {}, platform: "linux" });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, "1.4.0");
    assert.equal(descriptor.availability, "unverified");
    assert.equal(descriptor.capabilities.slots, true);
  });

  it("runs the slot named by harness_slot", async () => {
    const dir = scratch();
    const slot = makeSlot(dir, "codex-1.4.0", "1.4.0");
    writeSlots(dir.data, "codex", [slot.record]);
    const proc = fakeAppServer({ notifications: fixture("turn.json").notes });
    const { spawn, calls } = recordingSpawn(proc);
    const adapter = new CodexAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      // launchSpec 只在注入或 config 指定时才写 CODEX_HOME，这里显式注入以断言登录目录不变。
      codexHome: join(dir.home, ".codex"),
      envPath: "",
      env: {},
      platform: "linux",
      nodePath: "node-test",
      spawnImpl: spawn,
    });
    await collect(adapter.run(input({ harness_slot: "codex-1.4.0", workspace_path: dir.work })).events);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, "node-test");
    assert.equal(calls[0]!.args[0], slot.script);
    assert.equal(calls[0]!.args[1], "app-server");
    assert.equal(calls[0]!.env?.["CODEX_HOME"], join(dir.home, ".codex"));
  });

  it("falls back to the first usable slot without harness_slot", async () => {
    const dir = scratch();
    const broken = makeSlot(dir, "codex-0.0.1", "0.0.1", true);
    const good = makeSlot(dir, "codex-1.4.0", "1.4.0");
    writeSlots(dir.data, "codex", [broken.record, good.record]);
    const proc = fakeAppServer({ notifications: fixture("turn.json").notes });
    const { spawn, calls } = recordingSpawn(proc);
    const adapter = new CodexAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: "",
      env: {},
      platform: "linux",
      nodePath: "node-test",
      spawnImpl: spawn,
    });
    await collect(adapter.run(input({ workspace_path: dir.work })).events);
    assert.equal(calls[0]!.args[0], good.script);
  });

  it("rejects an unknown slot and an incomplete slot package", async () => {
    const dir = scratch();
    const broken = makeSlot(dir, "codex-broken", "1.0.0", true);
    writeSlots(dir.data, "codex", [broken.record]);
    const proc = fakeAppServer({ notifications: fixture("turn.json").notes });
    const { spawn } = recordingSpawn(proc);
    const adapter = new CodexAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: "",
      env: {},
      platform: "linux",
      nodePath: "node-test",
      spawnImpl: spawn,
    });
    await assert.rejects(
      () => collect(adapter.run(input({ harness_slot: "ghost", workspace_path: dir.work })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
        assert.match(error.message, /槽位不存在/);
        return true;
      },
    );
    await assert.rejects(
      () => collect(adapter.run(input({ harness_slot: "codex-broken", workspace_path: dir.work })).events),
      (error: unknown) => error instanceof NxcError && error.code === ERROR_CODES.HARNESS_NOT_INSTALLED,
    );
  });
});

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

