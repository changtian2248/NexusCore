import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES, NxcError, type AdapterEvent, type AdapterRunInput } from "@nexuscore/contracts";
import type { SpawnImpl } from "../src/adapters/cc-haha.js";
import { ClaudeCodeAdapter, fakeProcess } from "../src/adapters/claude-code.js";
import { slotHome, slotRoot, writeSlots } from "../src/install/slots.js";
import { api, boot, sessionOf, type TestApp } from "./support.js";

const fixtureDir = join(import.meta.dirname, "..", "..", "test", "fixtures", "claude-code");
const apps: TestApp[] = [];

after(async () => {
  for (const app of apps) await app.close();
});

function scratch(): { root: string; home: string; data: string; bin: string; work: string } {
  const root = mkdtempSync(join(tmpdir(), "claude-code-"));
  const home = join(root, "home");
  const data = join(root, "data");
  const bin = join(root, "bin");
  const work = join(root, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(data, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(work, { recursive: true });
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

function recordingSpawn(script: ReturnType<typeof fakeProcess> | Error): {
  spawn: SpawnImpl;
  calls: { command: string; args: readonly string[]; cwd: unknown; verbatim: unknown }[];
} {
  const calls: { command: string; args: readonly string[]; cwd: unknown; verbatim: unknown }[] = [];
  const spawn: SpawnImpl = (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd, verbatim: options.windowsVerbatimArguments });
    if (script instanceof Error) throw script;
    return script;
  };
  return { spawn, calls };
}

describe("claude-code describe", () => {
  it("is not_installed on an empty PATH and never spawns", async () => {
    const dir = scratch();
    let spawned = 0;
    const adapter = new ClaudeCodeAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: "",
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
    assert.match(descriptor.unavailable_reason ?? "", /claude\.exe/);
    assert.match(descriptor.unavailable_reason ?? "", /config\.json/);
    assert.deepEqual(descriptor.models, []);
    assert.equal(descriptor.capabilities.streaming, true);
    assert.equal(descriptor.capabilities.models, true); // A5：吃模型参数，目录空也能手填
    assert.deepEqual(descriptor.capabilities.efforts, ["low", "medium", "high", "xhigh", "max"]); // A5：auto 非法（静默降级）;
  });

  it("is ready when config.exe exists and credentials are non-empty", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "claude.exe");
    touch(exe, "exe");
    touch(join(dir.data, "harness", "claude-code", "config.json"), JSON.stringify({ exe }));
    touch(join(dir.home, ".claude", ".credentials.json"), "{}");
    const adapter = new ClaudeCodeAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: "" });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, null);
    assert.equal(descriptor.auth_state, "configured");
    assert.equal(descriptor.availability, "unverified");
    assert.equal(descriptor.unavailable_reason, null);
  });

  it("is not_configured when the exe exists but credentials are missing or empty", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "claude.exe");
    touch(exe);
    const adapter = new ClaudeCodeAdapter({ homeDir: dir.home, dataDir: dir.data, exePath: exe });
    const missing = await adapter.describe();
    assert.equal(missing.installed, true);
    assert.equal(missing.auth_state, "missing");
    assert.equal(missing.availability, "not_configured");

    touch(join(dir.home, ".claude", ".credentials.json"), "");
    const empty = await adapter.describe();
    assert.equal(empty.availability, "not_configured");
    assert.equal(empty.auth_state, "missing");
  });

  it("finds claude.cmd on PATH and ignores claude-haha.cmd and cc-haha.cmd", async () => {
    const dir = scratch();
    touch(join(dir.bin, "claude-haha.cmd"));
    touch(join(dir.bin, "cc-haha.cmd"));
    touch(join(dir.bin, "Claude.CMD"));
    const decoy = join(dir.root, "decoy");
    mkdirSync(decoy);
    touch(join(decoy, "claude-haha.cmd"));
    const adapter = new ClaudeCodeAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: [decoy, dir.bin].join(delimiter),
    });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, null);
    assert.equal(descriptor.availability, "not_configured");

    const onlyDecoy = new ClaudeCodeAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: decoy,
    });
    const missed = await onlyDecoy.describe();
    assert.equal(missed.installed, false);
    assert.equal(missed.availability, "not_installed");
  });

  it("treats a configured exe that does not exist as not installed", async () => {
    const dir = scratch();
    touch(join(dir.bin, "claude.cmd"));
    touch(
      join(dir.data, "harness", "claude-code", "config.json"),
      JSON.stringify({ exe: join(dir.bin, "missing.exe") }),
    );
    const adapter = new ClaudeCodeAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: dir.bin,
    });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, false);
  });
});

describe("claude-code argv", () => {
  it("passes a short prompt inline for an exe", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "claude.exe");
    touch(exe);
    const rec = recordingSpawn(fakeProcess({ stdout: ['{"type":"result","is_error":false}\n'] }));
    const adapter = new ClaudeCodeAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      exePath: exe,
      platform: "linux",
      spawnImpl: rec.spawn,
    });
    await collect(
      adapter.run(
        input({
          text: "列一下",
          effort: "high",
          permission_mode: "plan",
          model: "claude-sonnet-4-6",
          harness_session_id: "sess-9",
          workspace_path: dir.work,
        }),
      ).events,
    );
    const call = rec.calls[0]!;
    assert.equal(call.command, exe);
    assert.equal(call.verbatim, undefined);
    assert.deepEqual(call.args, [
      "-p",
      "列一下",
      "--verbose",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--effort",
      "high",
      "--permission-mode",
      "plan",
      "--model",
      "claude-sonnet-4-6",
      "--resume",
      "sess-9",
    ]);
    assert.equal(call.cwd, dir.work);
  });

  it("routes a cmd shim through cmd.exe and an @ file, then deletes the file", async () => {
    const dir = scratch();
    const shim = join(dir.bin, "claude.cmd");
    touch(shim);
    const inner = recordingSpawn(fakeProcess({ stdout: ['{"type":"result","is_error":false}\n'] }));
    const previous = process.env["ComSpec"];
    process.env["ComSpec"] = join(dir.bin, "cmd.exe");
    const prompt = "原文不要进命令行";
    let captured = "";
    const spawn: SpawnImpl = (command, args, options) => {
      const line = String(args[3] ?? "");
      const match = /@("?)([^"\s]+)/.exec(line);
      if (match?.[2]) captured = match[2];
      assert.equal(captured !== "" && existsSync(captured), true);
      assert.equal(readFileSync(captured, "utf8"), prompt);
      return inner.spawn(command, args, options);
    };
    try {
      const adapter = new ClaudeCodeAdapter({
        homeDir: dir.home,
        dataDir: dir.data,
        exePath: shim,
        platform: "linux",
        spawnImpl: spawn,
      });
      await collect(adapter.run(input({ text: prompt, workspace_path: dir.work })).events);
    } finally {
      if (previous === undefined) delete process.env["ComSpec"];
      else process.env["ComSpec"] = previous;
    }
    const call = inner.calls[0]!;
    assert.equal(call.command, join(dir.bin, "cmd.exe"));
    assert.deepEqual(call.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.equal(call.verbatim, true);
    const line = call.args[3]!;
    assert.equal(line.includes("原文不要进命令行"), false);
    assert.match(line, /-p @/);
    assert.match(line, /claude-code-/);
    assert.match(line, /\.prompt\.txt/);
    assert.equal(existsSync(captured), false);
  });

  it("writes an overlong exe prompt to a file and deletes it", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "claude.exe");
    touch(exe);
    const rec = recordingSpawn(fakeProcess({ stdout: ['{"type":"result","is_error":false}\n'] }));
    const adapter = new ClaudeCodeAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      exePath: exe,
      platform: "linux",
      spawnImpl: rec.spawn,
    });
    const text = "长".repeat(16_001);
    await collect(adapter.run(input({ text, workspace_path: dir.work })).events);
    const args = rec.calls[0]!.args;
    const prompt = args[args.indexOf("-p") + 1]!;
    assert.equal(prompt.startsWith("@"), true);
    const file = prompt.slice(1);
    assert.match(file, /claude-code-/);
    assert.equal(file.endsWith(".prompt.txt"), true);
    assert.equal(existsSync(file), false);
    assert.equal(args.includes(text), false);
  });

  it("rejects illegal model, effort, permission mode and session id without spawning", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "claude.exe");
    touch(exe);
    let spawned = 0;
    const adapter = new ClaudeCodeAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      exePath: exe,
      spawnImpl: () => {
        spawned += 1;
        throw new Error("不应启动");
      },
    });
    const cases: Partial<AdapterRunInput>[] = [
      { model: "claude sonnet" },
      { model: "a&b" },
      { effort: "auto" }, // A2/A5：xhigh 合法，auto 才是非法（静默降级）
      { permission_mode: "yolo" },
      { harness_session_id: "id with space" },
      { harness_session_id: "../etc" },
    ];
    for (const over of cases) {
      await assert.rejects(
        () => collect(adapter.run(input({ ...over, workspace_path: dir.work })).events),
        (error: unknown) => {
          assert.ok(error instanceof NxcError);
          assert.equal(error.code, ERROR_CODES.HARNESS_NOT_SUPPORTED);
          return true;
        },
      );
    }
    assert.equal(spawned, 0);
  });
});

describe("claude-code stream", () => {
  function adapterFor(stdout: string, stderr = "", exitCode = 0): { adapter: ClaudeCodeAdapter; work: string } {
    const dir = scratch();
    const exe = join(dir.bin, "claude.exe");
    touch(exe);
    return {
      work: dir.work,
      adapter: new ClaudeCodeAdapter({
        homeDir: dir.home,
        dataDir: dir.data,
        exePath: exe,
        platform: "linux",
        spawnImpl: () => fakeProcess({ stdout: [stdout], stderr: [stderr], exitCode }),
      }),
    };
  }

  it("maps partial messages and does not repeat the assistant block", async () => {
    const stdout = readFileSync(join(fixtureDir, "partial.ndjson"), "utf8");
    const { adapter, work } = adapterFor(stdout);
    const events = await collect(adapter.run(input({ workspace_path: work })).events);
    assert.deepEqual(
      events.map((event) => event.type),
      [
        "harness.session",
        "item.reasoning.delta",
        "item.text.delta",
        "item.text.delta",
        "item.tool_call",
        "item.tool_result",
        "usage",
      ],
    );
    assert.equal(dataOf(events[0])["harness_session_id"], "sess-cc-1");
    assert.equal(dataOf(events[1])["item_id"], "turn-1:reasoning:0");
    assert.equal(dataOf(events[1])["delta"], "先看目录。");
    assert.equal(dataOf(events[2])["item_id"], "turn-1:text:0");
    assert.equal(dataOf(events[2])["delta"], "我来列一下。");
    assert.equal(dataOf(events[3])["delta"], "马上。");
    assert.equal(dataOf(events[4])["item_id"], "turn-1:tool:call_1");
    assert.equal(dataOf(events[4])["call_id"], "call_1");
    assert.equal(dataOf(events[4])["tool"], "bash");
    assert.deepEqual(dataOf(events[4])["input"], { command: "ls" });
    assert.equal(dataOf(events[5])["status"], "ok");
    assert.equal(dataOf(events[5])["output"], "a.txt\nb.txt");
    assert.equal(dataOf(events[5])["error"], null);
    const usage = dataOf(events[6])["usage"] as Record<string, unknown>;
    assert.equal(usage.input_tokens, 11);
    assert.equal(usage.output_tokens, 7);
    assert.equal(usage.cache_read_tokens, 3);
    assert.equal(usage.cache_write_tokens, 2);
    assert.equal(usage.reasoning_tokens, null);
    assert.equal(usage.total_tokens, null);
    assert.equal(usage.source, "provider");
    assert.equal(usage.final, true);
    assert.equal(
      events.filter((event) => event.type === "item.text.delta").length,
      2,
    );
    assert.equal(
      events.filter((event) => event.type === "item.tool_call").length,
      1,
    );
  });

  it("emits assistant text and tools when there is no stream_event", async () => {
    const stdout = readFileSync(join(fixtureDir, "plain.ndjson"), "utf8");
    const { adapter, work } = adapterFor(stdout);
    const events = await collect(adapter.run(input({ workspace_path: work })).events);
    assert.deepEqual(
      events.map((event) => event.type),
      ["harness.session", "item.reasoning.delta", "item.text.delta", "item.tool_call", "item.tool_result", "usage"],
    );
    assert.equal(dataOf(events[1])["delta"], "直接答。");
    assert.equal(dataOf(events[2])["item_id"], "turn-1:text:0");
    assert.equal(dataOf(events[2])["delta"], "没有增量，整段发出。");
    assert.equal(dataOf(events[3])["call_id"], "call_9");
    assert.equal(dataOf(events[4])["output"], "/tmp/work");
  });

  it("emits usage then throws when result.is_error", async () => {
    const stdout = readFileSync(join(fixtureDir, "error.ndjson"), "utf8");
    const { adapter, work } = adapterFor(stdout);
    const seen: AdapterEvent[] = [];
    await assert.rejects(
      (async () => {
        for await (const event of adapter.run(input({ workspace_path: work })).events) seen.push(event);
      })(),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
        assert.equal(error.message.includes("sk-"), false);
        assert.match(error.message, /Not logged in/);
        return true;
      },
    );
    assert.ok(seen.some((event) => event.type === "usage"));
    const usage = dataOf(seen.find((event) => event.type === "usage"))["usage"] as Record<string, unknown>;
    assert.equal(usage.final, true);
    assert.equal(usage.input_tokens, 4);
  });

  it("redacts secrets from a non-zero exit", async () => {
    const { adapter, work } = adapterFor(
      "not json\n",
      "fail sk-supersecretkeyvalue Bearer tok.123 deadbeefdeadbeefdeadbeefdeadbeef\n",
      7,
    );
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: work })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
        assert.match(error.message, /退出码 7/);
        assert.equal(error.message.includes("sk-supersecretkeyvalue"), false);
        assert.equal(error.message.includes("tok.123"), false);
        assert.equal(error.message.includes("deadbeefdeadbeef"), false);
        assert.match(error.message, /\*\*\*/);
        return true;
      },
    );
  });

  it("maps spawn ENOENT to not installed", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "claude.exe");
    touch(exe);
    const error = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    const adapter = new ClaudeCodeAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      exePath: exe,
      spawnImpl: () => {
        throw error;
      },
    });
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: dir.work })).events),
      (caught: unknown) => {
        assert.ok(caught instanceof NxcError);
        assert.equal(caught.code, ERROR_CODES.HARNESS_NOT_INSTALLED);
        return true;
      },
    );
  });

  it("throws when the exe was never installed", async () => {
    const dir = scratch();
    const adapter = new ClaudeCodeAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: "" });
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: dir.work })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_NOT_INSTALLED);
        return true;
      },
    );
  });
});

describe("claude-code cancel", () => {
  it("ends the generator with AbortError", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "claude.exe");
    touch(exe);
    const proc = fakeProcess({ hang: true });
    const adapter = new ClaudeCodeAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      exePath: exe,
      platform: "linux",
      spawnImpl: () => proc,
    });
    const run = adapter.run(input({ workspace_path: dir.work }));
    const pending = collect(run.events);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await run.cancel();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "AbortError");
      return true;
    });
    assert.equal(proc.killed, true);
  });
});

describe("claude-code through the app", () => {
  function appAdapter(stdout: string, exitCode = 0): ClaudeCodeAdapter {
    const dir = scratch();
    const exe = join(dir.bin, "claude.exe");
    touch(exe);
    touch(join(dir.home, ".claude", ".credentials.json"), "{}");
    return new ClaudeCodeAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      exePath: exe,
      platform: "linux",
      spawnImpl: () => fakeProcess({ stdout: [stdout], exitCode }),
    });
  }

  it("runs a message to turn.completed succeeded", async () => {
    const stdout = readFileSync(join(fixtureDir, "partial.ndjson"), "utf8");
    const app = await boot([appAdapter(stdout)]);
    apps.push(app);
    const created = await api(app, "POST", "/api/v1/sessions", {
      body: { harness: "claude-code", title: "夹具" },
    });
    assert.equal(created.status, 201);
    const session = sessionOf(created.json);
    const sent = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, {
      body: { text: "列一下" },
    });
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
    const stdout = readFileSync(join(fixtureDir, "error.ndjson"), "utf8");
    const app = await boot([appAdapter(stdout, 1)]);
    apps.push(app);
    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "claude-code" } });
    const session = sessionOf(created.json);
    const sent = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, {
      body: { text: "失败一次" },
    });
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

  it("lists seven harnesses including a not_installed claude-code", async () => {
    const app = await boot();
    apps.push(app);
    const res = await api(app, "GET", "/api/v1/harnesses");
    const harnesses = (
      res.json as { harnesses: { id: string; availability: string; version: string | null }[] }
    ).harnesses;
    assert.deepEqual(
      harnesses.map((item) => item.id).sort(),
      ["antigravity", "cc-haha", "claude-code", "codex", "dsh", "hermes", "mcode", "mock"],
    );
    const claude = harnesses.find((item) => item.id === "claude-code")!;
    assert.equal(claude.availability, "not_installed");
    assert.equal(claude.version, null);
  });
});

describe("claude-code 托管槽位", () => {
  function makeSlot(
    dir: { data: string },
    id: string,
    version: string,
    broken = false,
  ): { id: string; root: string; home: string; defaultProfile: string; version: string } {
    const root = slotRoot(dir.data, "claude-code", id);
    const home = slotHome(dir.data, "claude-code", id);
    if (!broken) {
      const pkgDir = join(root, "node_modules", "@anthropic-ai", "claude-code");
      touch(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "@anthropic-ai/claude-code", version, bin: { claude: "./cli.js" } }),
      );
      touch(join(pkgDir, "cli.js"), "#!/usr/bin/env node\n");
    }
    return { id, root, home, defaultProfile: "", version };
  }

  function cliOf(record: { root: string }): string {
    return join(record.root, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
  }

  it("describe 认可槽位并报出包内版本", async () => {
    const dir = scratch();
    const record = makeSlot(dir, "claude-code-1.0.7", "1.0.7");
    writeSlots(dir.data, "claude-code", [record]);
    touch(join(dir.home, ".claude", ".credentials.json"), "{}");
    const adapter = new ClaudeCodeAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: "" });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, "1.0.7");
    assert.equal(descriptor.availability, "unverified");
    assert.equal(descriptor.capabilities.slots, true);
  });

  it("按 harness_slot 用 node 启动槽位的 JS 入口", async () => {
    const dir = scratch();
    const record = makeSlot(dir, "claude-code-1.0.7", "1.0.7");
    writeSlots(dir.data, "claude-code", [record]);
    const rec = recordingSpawn(fakeProcess({ stdout: ['{"type":"result","is_error":false}\n'] }));
    const adapter = new ClaudeCodeAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: "",
      nodePath: "node-test",
      platform: "linux",
      spawnImpl: rec.spawn,
    });
    await collect(
      adapter.run(input({ harness_slot: "claude-code-1.0.7", workspace_path: dir.work })).events,
    );
    const call = rec.calls[0]!;
    assert.equal(call.command, "node-test");
    assert.equal(call.args[0], cliOf(record));
    assert.equal(call.args.includes("-p"), true);
    assert.equal(call.args.includes("--output-format"), true);
    assert.equal(call.verbatim, undefined);
  });

  it("未指定槽位时默认选中第一个可用槽位", async () => {
    const dir = scratch();
    const broken = makeSlot(dir, "claude-code-0.9.0", "0.9.0", true);
    const good = makeSlot(dir, "claude-code-1.0.7", "1.0.7");
    writeSlots(dir.data, "claude-code", [broken, good]);
    const rec = recordingSpawn(fakeProcess({ stdout: ['{"type":"result","is_error":false}\n'] }));
    const adapter = new ClaudeCodeAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: "",
      nodePath: "node-test",
      platform: "linux",
      spawnImpl: rec.spawn,
    });
    await collect(adapter.run(input({ workspace_path: dir.work })).events);
    assert.equal(rec.calls[0]!.args[0], cliOf(good));
  });

  it("槽位不存在与包不完整分别报不同错误", async () => {
    const dir = scratch();
    const broken = makeSlot(dir, "claude-code-1.0.7", "1.0.7", true);
    writeSlots(dir.data, "claude-code", [broken]);
    const rec = recordingSpawn(fakeProcess({ stdout: ['{"type":"result","is_error":false}\n'] }));
    const adapter = new ClaudeCodeAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: "",
      nodePath: "node-test",
      platform: "linux",
      spawnImpl: rec.spawn,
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
      () =>
        collect(
          adapter.run(input({ harness_slot: "claude-code-1.0.7", workspace_path: dir.work })).events,
        ),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_NOT_INSTALLED);
        assert.match(error.message, /包不完整/);
        return true;
      },
    );
    assert.equal(rec.calls.length, 0);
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
