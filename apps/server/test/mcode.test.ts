import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES, NxcError, type AdapterEvent, type AdapterRunInput, type Usage } from "@nexuscore/contracts";
import { McodeAdapter, fakeProcess, type SpawnImpl } from "../src/adapters/mcode.js";
import { slotHome, slotRoot, writeSlots, type SlotRecord } from "../src/install/slots.js";
import { api, boot, sessionOf, type TestApp } from "./support.js";

const fixtureDir = join(import.meta.dirname, "..", "..", "test", "fixtures", "mcode");
const apps: TestApp[] = [];
const SECRET = "sk-mcode-fixture-secret-value";

after(async () => {
  for (const app of apps) await app.close();
});

function scratch(): { root: string; data: string; home: string; work: string } {
  const root = mkdtempSync(join(tmpdir(), "mcode-"));
  const data = join(root, "data");
  const home = join(root, "home");
  const work = join(root, "work");
  mkdirSync(data, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  return { root, data, home, work };
}

/** 在临时目录里放一个假的 @minimax-ai/code 包，返回 root。 */
function plantPackage(parent: string, layout: "nested" | "direct" = "nested"): string {
  const root = layout === "nested" ? join(parent, "install") : join(parent, "pkg");
  const pkgDir = layout === "nested" ? join(root, "node_modules", "@minimax-ai", "code") : root;
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: "@minimax-ai/code", version: "0.8.8", bin: { mcode: "./cli.js" } }),
  );
  writeFileSync(join(pkgDir, "cli.js"), "");
  return root;
}

/** 在临时 dataDir 下造一个托管槽位（可选择把假包弄坏）。 */
function plantSlot(data: string, id: string, version: string, broken = false): SlotRecord {
  const root = slotRoot(data, "mcode", id);
  const pkgDir = join(root, "node_modules", "@minimax-ai", "code");
  mkdirSync(pkgDir, { recursive: true });
  if (broken) {
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@minimax-ai/code", version }));
  } else {
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "@minimax-ai/code", version, bin: { mcode: "./cli.js" } }),
    );
    writeFileSync(join(pkgDir, "cli.js"), "");
  }
  return { id, root, home: slotHome(data, "mcode", id), defaultProfile: "", version };
}

function slotCli(record: SlotRecord): string {
  return join(record.root, "node_modules", "@minimax-ai", "code", "cli.js");
}

function writeConfig(data: string, config: { root?: string; data_dir?: string; omit_model_flag?: boolean }): void {
  const dir = join(data, "harness", "mcode");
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
  platform: NodeJS.Platform = "linux",
): { adapter: McodeAdapter; calls: ReturnType<typeof recordingSpawn>["calls"]; proc: ReturnType<typeof fakeProcess> } {
  const proc = fakeProcess({ stdout: [stdout], stderr: stderr === "" ? [] : [stderr], exitCode });
  const recorded = recordingSpawn(proc);
  const adapter = new McodeAdapter({
    dataDir: dir.data,
    homeDir: dir.home,
    platform,
    spawnImpl: recorded.spawn,
    nodePath: "node-test",
  });
  return { adapter, calls: recorded.calls, proc };
}

describe("mcode describe", () => {
  it("reports not_installed without config and without a global package", async () => {
    const dir = scratch();
    const adapter = new McodeAdapter({ dataDir: dir.data, homeDir: dir.home, platform: "linux" });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, false);
    assert.equal(descriptor.version, null);
    assert.equal(descriptor.auth_state, "missing");
    assert.equal(descriptor.availability, "not_installed");
    assert.match(descriptor.unavailable_reason ?? "", /没找到 MiniMax Code/);
    assert.equal(descriptor.capabilities.streaming, true);
    assert.equal(descriptor.capabilities.slots, true);
    assert.deepEqual(descriptor.capabilities.permission_modes, ["smart", "full", "off"]);
    assert.deepEqual(descriptor.models.map((model) => model.id), ["minimax/MiniMax-M3.1-Flash"]);
  });

  it("is ready when auth.json exists and never reads its contents", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root);
    const mcodeData = join(dir.root, "mcode-data");
    mkdirSync(mcodeData, { recursive: true });
    writeFileSync(join(mcodeData, "auth.json"), JSON.stringify({ token: SECRET }));
    writeConfig(dir.data, { root, data_dir: mcodeData });

    const adapter = new McodeAdapter({ dataDir: dir.data, homeDir: dir.home, platform: "linux" });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, "0.8.8");
    assert.equal(descriptor.auth_state, "configured");
    assert.equal(descriptor.availability, "unverified");
    assert.equal(descriptor.unavailable_reason, null);
    assert.equal(JSON.stringify(descriptor).includes(SECRET), false);
  });

  it("BUG-A4-1: minimax_api / custom_provider 真形状才算登录，值不外泄", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root, "direct");
    const mcodeData = join(dir.home, ".minimax");
    mkdirSync(mcodeData, { recursive: true });
    writeFileSync(
      join(mcodeData, "config.yaml"),
      `defaultModel: minimax/x\nminimax_api:\n  apiKey: ${SECRET}\n`,
    );
    writeConfig(dir.data, { root });

    const descriptor = await new McodeAdapter({ dataDir: dir.data, homeDir: dir.home }).describe();
    assert.equal(descriptor.availability, "unverified");
    assert.equal(descriptor.auth_state, "configured");
    assert.equal(JSON.stringify(descriptor).includes(SECRET), false);
  });

  it("is not_configured when the root is valid but no login is present", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root);
    writeConfig(dir.data, { root, data_dir: join(dir.root, "empty-data") });
    mkdirSync(join(dir.root, "empty-data"), { recursive: true });

    const descriptor = await new McodeAdapter({ dataDir: dir.data, homeDir: dir.home }).describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.availability, "not_configured");
    assert.equal(descriptor.auth_state, "missing");
    assert.match(descriptor.unavailable_reason ?? "", /auth\.json/);
  });

  it("ignores an empty auth.json", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root);
    const mcodeData = join(dir.root, "mcode-data");
    mkdirSync(mcodeData, { recursive: true });
    writeFileSync(join(mcodeData, "auth.json"), "");
    writeConfig(dir.data, { root, data_dir: mcodeData });

    const descriptor = await new McodeAdapter({ dataDir: dir.data, homeDir: dir.home }).describe();
    assert.equal(descriptor.availability, "not_configured");
  });
});

describe("mcode run", () => {
  it("spawns with the exact argv order and writes the prompt to stdin", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root);
    const mcodeData = join(dir.root, "mcode-data");
    writeConfig(dir.data, { root, data_dir: mcodeData });
    const { adapter, calls, proc } = adapterWith(dir, fixture("success.ndjson"));

    const events = await collect(
      adapter
        .run(
          input({
            harness_session_id: "session-abc",
            effort: "high",
            model: "minimax/MiniMax-M3.1-Flash",
            workspace_path: dir.work,
          }),
        )
        .events,
    );
    assert.ok(events.length > 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, "node-test");
    assert.deepEqual(calls[0]!.args, [
      join(root, "node_modules", "@minimax-ai", "code", "cli.js"),
      "exec",
      "--input",
      "-",
      "--input-format",
      "json",
      "--output-format",
      "stream-json",
      "--permission",
      "smart",
      "--no-ptc",
      "--session",
      "session-abc",
      "--effort",
      "high",
      "--model",
      "minimax/MiniMax-M3.1-Flash",
      "--cwd",
      dir.work,
    ]);
    assert.equal(calls[0]!.env?.["MINIMAX_DATA_DIR"], mcodeData);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(proc.stdinText, `${JSON.stringify({ prompt: "你好" })}\n`);
  });

  it("omits --model when omit_model_flag is set and skips MINIMAX_DATA_DIR without data_dir", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root);
    writeConfig(dir.data, { root, omit_model_flag: true });
    const { adapter, calls } = adapterWith(dir, fixture("bad-lines.ndjson"));

    await collect(adapter.run(input({ model: "minimax/MiniMax-M3.1-Flash", effort: "low" })).events);
    assert.equal(calls[0]!.args.includes("--model"), false);
    assert.equal(calls[0]!.args.includes("--session"), false);
    assert.deepEqual(calls[0]!.args.slice(-4), ["--effort", "low", "--cwd", join(dir.data, "workspaces", "sess-1")]);
    assert.equal(calls[0]!.env?.["MINIMAX_DATA_DIR"], undefined);
    assert.equal(existsSync(join(dir.data, "workspaces", "sess-1")), true);
  });

  it("refuses an unsupported permission mode without spawning", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root);
    writeConfig(dir.data, { root });
    const recorded = recordingSpawn(fakeProcess({ stdout: [] }));
    const adapter = new McodeAdapter({ dataDir: dir.data, homeDir: dir.home, spawnImpl: recorded.spawn });

    await assert.rejects(
      () => collect(adapter.run(input({ permission_mode: "ask" })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_NOT_SUPPORTED);
        assert.match(error.message, /ask/);
        return true;
      },
    );
    assert.equal(recorded.calls.length, 0);
  });

  it("maps the success fixture without repeating completed content", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root);
    writeConfig(dir.data, { root });
    const { adapter } = adapterWith(dir, fixture("success.ndjson"));

    const events = await collect(adapter.run(input()).events);
    assert.deepEqual(
      events.map((event) => event.type),
      [
        "harness.session",
        "item.reasoning.delta",
        "item.text.delta",
        "item.tool_call",
        "item.tool_result",
        "item.text.delta",
        "usage",
      ],
    );
    assert.deepEqual(events[0]!.data, { harness_session_id: "session-abc" });
    assert.deepEqual(events[1]!.data, { item_id: "turn-1:reasoning:m1:reasoning", delta: "先看目录" });
    assert.deepEqual(events[2]!.data, { item_id: "turn-1:text:m1:message", delta: "我来查。" });
    assert.deepEqual(events[5]!.data, { item_id: "turn-1:text:m1:message", delta: "查完了。" }, "completed 全文只补没流到的尾巴");
    const call = events[3]!.data as { call_id: string; tool: string; input: unknown };
    assert.equal(call.call_id, "call-1");
    assert.equal(call.tool, "bash");
    assert.deepEqual(call.input, { cmd: "ls" });
    const result = events[4]!.data as { call_id: string; status: string; output: unknown };
    assert.equal(result.call_id, "call-1");
    assert.equal(result.status, "ok");
    assert.equal(result.output, "a.txt");
    const usage = (events[6]!.data as { usage: Usage }).usage;
    assert.equal(usage.input_tokens, 12);
    assert.equal(usage.output_tokens, 6);
    assert.equal(usage.cache_read_tokens, 1);
    assert.equal(usage.cache_write_tokens, 2);
    assert.equal(usage.reasoning_tokens, 3);
    assert.equal(usage.total_tokens, 24);
    assert.equal(usage.source, "provider");
    assert.equal(usage.final, true);
  });

  it("keeps snake_case usage and marks an incomplete usage unknown", async () => {
    const dir = scratch();
    writeConfig(dir.data, { root: plantPackage(dir.root) });
    const { adapter } = adapterWith(dir, fixture("bad-lines.ndjson"));

    const events = await collect(adapter.run(input()).events);
    assert.deepEqual(
      events.map((event) => event.type),
      ["harness.session", "usage", "adapter.warning"],
    );
    const usage = (events[1]!.data as { usage: Usage }).usage;
    assert.equal(usage.input_tokens, 7);
    assert.equal(usage.output_tokens, 8);
    assert.equal(usage.total_tokens, 15);
    assert.equal(usage.cache_read_tokens, null);
    assert.equal(usage.source, "unknown");
  });

  it("emits earlier events before failing on exec.completed", async () => {
    const dir = scratch();
    writeConfig(dir.data, { root: plantPackage(dir.root) });
    const { adapter } = adapterWith(dir, fixture("failed.ndjson"), 1);
    const seen: AdapterEvent[] = [];

    await assert.rejects(
      () =>
        (async () => {
          for await (const event of adapter.run(input()).events) seen.push(event);
        })(),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_QUOTA_EXHAUSTED);
        assert.match(error.message, /额度不足/);
        return true;
      },
    );
    assert.deepEqual(
      seen.map((event) => event.type),
      ["harness.session", "item.text.delta"],
    );
  });

  it("redacts a non-zero exit and never leaks the raw secret", async () => {
    const dir = scratch();
    writeConfig(dir.data, { root: plantPackage(dir.root) });
    const { adapter } = adapterWith(dir, "不是 json\n", 5, `boom ${SECRET}\n`);

    await assert.rejects(
      () => collect(adapter.run(input()).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
        assert.match(error.message, /退出码 5/);
        assert.equal(error.message.includes(SECRET), false);
        assert.match(error.message, /\*\*\*/);
        return true;
      },
    );
  });

  it("maps a spawn ENOENT to not installed", async () => {
    const dir = scratch();
    writeConfig(dir.data, { root: plantPackage(dir.root) });
    const error = Object.assign(new Error("spawn node ENOENT"), { code: "ENOENT" });
    const adapter = new McodeAdapter({ dataDir: dir.data, homeDir: dir.home, spawnImpl: recordingSpawn(error).spawn });

    await assert.rejects(
      () => collect(adapter.run(input()).events),
      (caught: unknown) => caught instanceof NxcError && caught.code === ERROR_CODES.HARNESS_NOT_INSTALLED,
    );
  });

  it("throws when the workspace is missing and does not spawn", async () => {
    const dir = scratch();
    writeConfig(dir.data, { root: plantPackage(dir.root) });
    const recorded = recordingSpawn(fakeProcess({ stdout: [] }));
    const adapter = new McodeAdapter({ dataDir: dir.data, homeDir: dir.home, spawnImpl: recorded.spawn });

    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: join(dir.root, "missing") })).events),
      (error: unknown) => error instanceof NxcError && error.code === ERROR_CODES.HARNESS_BAD_WORKSPACE,
    );
    assert.equal(recorded.calls.length, 0);
  });

  it("throws AbortError when a hanging process is cancelled", async () => {
    const dir = scratch();
    writeConfig(dir.data, { root: plantPackage(dir.root) });
    const proc = fakeProcess({ hang: true });
    const adapter = new McodeAdapter({
      dataDir: dir.data,
      homeDir: dir.home,
      platform: "linux",
      spawnImpl: recordingSpawn(proc).spawn,
    });
    const run = adapter.run(input());
    const consuming = collect(run.events);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await run.cancel();
    await assert.rejects(consuming, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "AbortError");
      return true;
    });
    assert.equal(proc.killed, true);
  });
});

describe("mcode integration", () => {
  function mcodeApp(stdout: string, exitCode = 0): Promise<TestApp> {
    const dir = scratch();
    const root = plantPackage(dir.root);
    const mcodeData = join(dir.root, "mcode-data");
    mkdirSync(mcodeData, { recursive: true });
    writeFileSync(join(mcodeData, "auth.json"), "{}");
    writeConfig(dir.data, { root, data_dir: mcodeData });
    const proc = () => fakeProcess({ stdout: [stdout], exitCode });
    return boot([new McodeAdapter({ dataDir: dir.data, homeDir: dir.home, spawnImpl: proc })]).then((app) => {
      apps.push(app);
      return app;
    });
  }

  it("runs a turn to succeeded through the http api", async () => {
    const app = await mcodeApp(fixture("success.ndjson"));
    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "mcode" } });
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
    const app = await mcodeApp(fixture("failed.ndjson"), 1);
    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "mcode" } });
    const session = sessionOf(created.json);
    await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "炸" } });
    await waitIdle(app, session.id);

    const page = await api(app, "GET", `/api/v1/events?session_id=${session.id}`);
    const events = (page.json as { events: { type: string; data: { status?: string; error?: { code: string } } }[] })
      .events;
    assert.ok(events.some((event) => event.type === "item.text.delta"));
    const completed = events.find((event) => event.type === "turn.completed");
    assert.equal(completed!.data.status, "failed");
    assert.equal(completed!.data.error!.code, ERROR_CODES.HARNESS_QUOTA_EXHAUSTED);
    assert.equal((await api(app, "GET", "/api/v1/health")).status, 200);
  });

  it("lists mock, cc-haha, dsh, mcode and antigravity by default", async () => {
    const app = await boot();
    apps.push(app);
    const res = await api(app, "GET", "/api/v1/harnesses");
    const harnesses = (
      res.json as { harnesses: { id: string; availability: string; unavailable_reason: string | null }[] }
    ).harnesses;
    assert.deepEqual(
      harnesses.map((item) => item.id),
      ["mock", "cc-haha", "dsh", "mcode", "antigravity", "claude-code", "codex", "hermes"],
    );
    const mcode = harnesses.find((item) => item.id === "mcode")!;
    assert.equal(mcode.availability, "not_installed");
    assert.match(mcode.unavailable_reason ?? "", /MiniMax/);
  });
});

async function waitIdle(app: TestApp, id: string): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const res = await api(app, "GET", `/api/v1/sessions/${id}`);
    const session = sessionOf(res.json);
    if (session.status !== "running") return;
    if (Date.now() > deadline) throw new Error("会话没有结束");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("mcode managed slots", () => {
  it("describe reports a slot-only install as ready", async () => {
    const dir = scratch();
    const record = plantSlot(dir.data, "mcode-0.9.1", "0.9.1");
    writeSlots(dir.data, "mcode", [record]);
    const mcodeData = join(dir.home, ".minimax");
    mkdirSync(mcodeData, { recursive: true });
    writeFileSync(join(mcodeData, "auth.json"), JSON.stringify({ token: SECRET }));

    const descriptor = await new McodeAdapter({ dataDir: dir.data, homeDir: dir.home, platform: "linux" }).describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, "0.9.1");
    assert.equal(descriptor.availability, "unverified");
    assert.equal(descriptor.capabilities.slots, true);
  });

  it("uses the first usable slot when no harness_slot is given", async () => {
    const dir = scratch();
    const record = plantSlot(dir.data, "mcode-0.9.1", "0.9.1");
    writeSlots(dir.data, "mcode", [record]);
    const { adapter, calls } = adapterWith(dir, fixture("success.ndjson"));

    await collect(adapter.run(input()).events);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, "node-test");
    assert.equal(calls[0]!.args[0], slotCli(record));
    assert.equal(calls[0]!.args.includes("exec"), true);
  });

  it("uses the slot named by harness_slot", async () => {
    const dir = scratch();
    const first = plantSlot(dir.data, "mcode-0.9.0", "0.9.0");
    const second = plantSlot(dir.data, "mcode-0.9.1", "0.9.1");
    writeSlots(dir.data, "mcode", [first, second]);
    const { adapter, calls } = adapterWith(dir, fixture("success.ndjson"));

    await collect(adapter.run(input({ harness_slot: "mcode-0.9.1" })).events);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.args[0], slotCli(second));
    assert.notEqual(calls[0]!.args[0], slotCli(first));
  });

  it("rejects an unknown slot and an incomplete slot package", async () => {
    const dir = scratch();
    const broken = plantSlot(dir.data, "mcode-broken", "0.9.2", true);
    writeSlots(dir.data, "mcode", [broken]);
    const { adapter, calls } = adapterWith(dir, fixture("success.ndjson"));

    await assert.rejects(
      () => collect(adapter.run(input({ harness_slot: "ghost" })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
        assert.match(error.message, /槽位不存在/);
        return true;
      },
    );
    await assert.rejects(
      () => collect(adapter.run(input({ harness_slot: "mcode-broken" })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_NOT_INSTALLED);
        assert.match(error.message, /包不完整/);
        return true;
      },
    );
    assert.equal(calls.length, 0);
  });
});
