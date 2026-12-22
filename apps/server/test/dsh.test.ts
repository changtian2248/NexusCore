import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES, NxcError, type AdapterEvent, type AdapterRunInput, type Usage } from "@nexuscore/contracts";
import { DshAdapter, fakeProcess, type SpawnImpl } from "../src/adapters/dsh.js";
import { api, boot, sessionOf, type TestApp } from "./support.js";

const fixtureDir = join(import.meta.dirname, "..", "..", "test", "fixtures", "dsh");
const apps: TestApp[] = [];

after(async () => {
  for (const app of apps) await app.close();
});

function scratch(): { root: string; data: string; home: string; work: string } {
  const root = mkdtempSync(join(tmpdir(), "dsh-"));
  const data = join(root, "data");
  const home = join(root, "dsh-home");
  const work = join(root, "work");
  mkdirSync(data, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  return { root, data, home, work };
}

/**
 * 在临时目录里放一个假的 @deepseek-ai/dsh 包，返回槽位 root。
 * headless 默认按版本号给一份最小特征：0.2.2 起带权限旗，更早的只有 --json / --session-id。
 */
function plantPackage(parent: string, version: string, layout: "nested" | "direct" = "nested"): string {
  const root = layout === "nested" ? join(parent, `slot-${version}`) : join(parent, "pkg");
  const pkgDir = layout === "nested" ? join(root, "node_modules", "@deepseek-ai", "dsh") : root;
  mkdirSync(join(pkgDir, "lib"), { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: "@deepseek-ai/dsh", version, bin: { dsh: "lib/bin.js" } }),
  );
  writeFileSync(join(pkgDir, "lib", "bin.js"), "");
  const headlessDir =
    layout === "nested"
      ? join(root, "node_modules", "@deepseek-ai", "dsh-headless")
      : join(pkgDir, "..", "dsh-headless");
  plantHeadless(headlessDir, versionAtLeast(version, 0, 2, 2) ? "k2" : "k1");
  return root;
}

/** 假 headless 包。k0 没有 --json，k1 有事件流但没有权限旗，k2 两者都有。 */
function plantHeadless(dir: string, group: "k0" | "k1" | "k2", usage: "camel" | "snake" = "camel"): void {
  mkdirSync(join(dir, "lib"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-headless", version: "0.0.0" }));
  writeFileSync(join(dir, "lib", "index.js"), "export {}\n");
  const flags = ["--profile headless"];
  if (group !== "k0") flags.push('.option("--json"', '.option("--session-id <id>"');
  if (group === "k2") flags.push('.option("--permission-mode <preset>"', '.option("--approval-policy <policy>"', '.option("--add-dir <path>"');
  writeFileSync(join(dir, "lib", "startup.js"), `${flags.join("\n")}\n`);
  const usageKeys =
    usage === "snake"
      ? "input_tokens output_tokens cache_read_tokens cache_write_tokens reasoning_tokens total_tokens"
      : "inputTokens outputTokens cacheReadTokens cacheWriteTokens reasoningTokens totalTokens";
  writeFileSync(
    join(dir, "lib", "json-stream-x.js"),
    `type: "session"\ntype: "status"\ntype: "thinking"\ntype: "text"\ntype: "tool_call"\ntype: "tool_result"\ntype: "final"\ntype: "error"\n${usageKeys}\n`,
  );
}

function versionAtLeast(version: string, major: number, minor: number, patch: number): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  return parts[0]! > major || (parts[0] === major && (parts[1]! > minor || (parts[1] === minor && parts[2]! >= patch)));
}

function writeSlots(
  data: string,
  slots: { id: string; root: string; dsh_home: string; label?: string; default_profile?: string }[],
): void {
  const dir = join(data, "harness", "dsh");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "slots.json"), JSON.stringify({ slots }));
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

describe("dsh describe", () => {
  it("reports not_installed when slots.json is missing", async () => {
    const dir = scratch();
    const adapter = new DshAdapter({ dataDir: dir.data });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, false);
    assert.equal(descriptor.version, null);
    assert.equal(descriptor.auth_state, "unknown");
    assert.equal(descriptor.availability, "not_installed");
    assert.match(descriptor.unavailable_reason ?? "", /一键装一个槽位/);
    assert.equal(descriptor.capabilities.slots, true);
    assert.deepEqual(descriptor.models, []);
  });

  it("is installed (credentials unknown, not ready) for a 0.2.2-rc.5 slot and advertises three permission modes", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root, "0.2.2-rc.5");
    writeSlots(dir.data, [{ id: "dsh-0.2.2-rc.5", root, dsh_home: dir.home, label: "DSH 0.2" }]);
    const adapter = new DshAdapter({ dataDir: dir.data });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, "0.2.2-rc.5");
    assert.equal(descriptor.availability, "not_configured");
    assert.equal(descriptor.install_state, "installed_unconfigured");
    assert.match(descriptor.unavailable_reason ?? "", /凭据/);
    assert.deepEqual(descriptor.capabilities.permission_modes, [
      "read-only",
      "workspace-write",
      "danger-full-access",
    ]);
    assert.equal(descriptor.capabilities.models, true);
    assert.deepEqual(descriptor.capabilities.efforts, ["low", "medium", "high", "max"]);
  });

  it("drops permission modes for a 0.1.7-rc.2 slot and skips an invalid slot", async () => {
    const dir = scratch();
    const valid = plantPackage(dir.root, "0.1.7-rc.2");
    writeSlots(dir.data, [
      { id: "broken", root: join(dir.root, "missing"), dsh_home: dir.home },
      { id: "dsh-0.1.7-rc.2", root: valid, dsh_home: dir.home },
    ]);
    const adapter = new DshAdapter({ dataDir: dir.data });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, "0.1.7-rc.2");
    assert.deepEqual(descriptor.capabilities.permission_modes, []);
    assert.match(descriptor.description, /1 个：dsh-0\.1\.7-rc\.2@0\.1\.7-rc\.2/);
  });

  it("accepts a root that is the package itself and ignores a broken slots.json", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root, "0.3.0-rc.3", "direct");
    writeSlots(dir.data, [{ id: "dsh-0.3.0-rc.3", root, dsh_home: dir.home }]);
    const adapter = new DshAdapter({ dataDir: dir.data });
    assert.equal((await adapter.describe()).version, "0.3.0-rc.3");

    writeFileSync(join(dir.data, "harness", "dsh", "slots.json"), "{ not json");
    assert.equal((await adapter.describe()).availability, "not_installed");
  });
});

describe("dsh argv", () => {
  it("spawns node with the exact flag order, DSH_HOME and the prompt on stdin only", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root, "0.3.0-rc.3");
    writeSlots(dir.data, [
      { id: "dsh-0.3.0-rc.3", root, dsh_home: dir.home, default_profile: "headless" },
    ]);
    const proc = fakeProcess({ stdout: ['{"type":"final","sessionId":"s","reason":"stop","text":""}\n'] });
    const { spawn, calls } = recordingSpawn(proc);
    const adapter = new DshAdapter({ dataDir: dir.data, spawnImpl: spawn, nodePath: "node-test" });
    const events = await collect(
      adapter.run(
        input({
          text: "跑测试",
          harness_session_id: "session-1",
          permission_mode: "read-only",
          workspace_path: dir.work,
        }),
      ).events,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, "node-test");
    assert.deepEqual(calls[0]!.args, [
      join(root, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
      "--profile",
      "headless",
      "--json",
      "--session-id",
      "session-1",
      "--permission-mode",
      "read-only",
      "-",
    ]);
    assert.equal(calls[0]!.cwd, dir.work);
    assert.equal(calls[0]!.env?.["DSH_HOME"], dir.home);
    assert.equal(proc.stdinText, "跑测试\n");
    assert.equal(events.some((event) => event.type === "item.text.delta"), false);
  });

  it("refuses --permission-mode on 0.1.x without spawning", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root, "0.1.7-rc.2");
    writeSlots(dir.data, [{ id: "old", root, dsh_home: dir.home }]);
    let spawned = 0;
    const adapter = new DshAdapter({
      dataDir: dir.data,
      spawnImpl: () => {
        spawned += 1;
        throw new Error("不该启动");
      },
    });
    await assert.rejects(
      () => collect(adapter.run(input({ permission_mode: "read-only" })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_NOT_SUPPORTED);
        assert.match(error.message, /0\.1\.7-rc\.2/);
        return true;
      },
    );
    assert.equal(spawned, 0);
  });

  it("throws for an unknown slot and for no slots at all", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root, "0.3.0-rc.3");
    writeSlots(dir.data, [{ id: "only", root, dsh_home: dir.home }]);
    const adapter = new DshAdapter({ dataDir: dir.data });
    await assert.rejects(
      () => collect(adapter.run(input({ harness_slot: "nope" })).events),
      (error: unknown) => error instanceof NxcError && error.code === ERROR_CODES.HARNESS_EXEC_FAILED,
    );

    const empty = new DshAdapter({ dataDir: join(dir.root, "empty-data") });
    await assert.rejects(
      () => collect(empty.run(input()).events),
      (error: unknown) => error instanceof NxcError && error.code === ERROR_CODES.HARNESS_NOT_INSTALLED,
    );
  });

  it("rejects a workspace that is not a directory", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root, "0.3.0-rc.3");
    writeSlots(dir.data, [{ id: "only", root, dsh_home: dir.home }]);
    const adapter = new DshAdapter({ dataDir: dir.data });
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: join(dir.root, "no-such-dir") })).events),
      (error: unknown) => error instanceof NxcError && error.code === ERROR_CODES.HARNESS_BAD_WORKSPACE,
    );
  });
});

describe("dsh events", () => {
  function adapterWith(dir: ReturnType<typeof scratch>, stdout: string, exitCode = 0, stderr = ""): DshAdapter {
    const root = plantPackage(dir.root, "0.3.0-rc.3");
    writeSlots(dir.data, [{ id: "dsh-0.3.0-rc.3", root, dsh_home: dir.home }]);
    const proc = fakeProcess({ stdout: [stdout], stderr: stderr === "" ? [] : [stderr], exitCode });
    return new DshAdapter({ dataDir: dir.data, spawnImpl: recordingSpawn(proc).spawn });
  }

  it("maps success.ndjson in order and totals usage once", async () => {
    const dir = scratch();
    const events = await collect(adapterWith(dir, fixture("success.ndjson")).run(input()).events);
    const types = events.map((event) => event.type);
    assert.deepEqual(types, [
      "harness.session",
      "item.reasoning.delta",
      "item.text.delta",
      "item.tool_call",
      "item.tool_result",
      "usage",
      "item.text.delta",
      "usage",
      "usage",
    ]);

    const reasoning = events[1]!.data as { item_id: string; delta: string };
    assert.equal(reasoning.item_id, "turn-1:reasoning:0");
    assert.equal(reasoning.delta, "先看一下目录");

    const call = events[3]!.data as { call_id: string; tool: string; input: { cmd: string } };
    const result = events[4]!.data as { call_id: string; status: string; output: string };
    assert.equal(call.call_id, "call-1");
    assert.equal(call.tool, "bash");
    assert.equal(result.call_id, "call-1");
    assert.equal(result.status, "ok");
    assert.equal(result.output, "a.txt");

    const step = (events[5]!.data as { usage: Usage }).usage;
    assert.equal(step.final, false);
    assert.equal(step.input_tokens, 10);
    assert.equal(step.cache_read_tokens, 1);
    assert.equal(step.reasoning_tokens, 3);
    assert.equal(step.source, "provider");

    const total = (events[8]!.data as { usage: Usage }).usage;
    assert.equal(total.final, true);
    assert.equal(total.input_tokens, 15);
    assert.equal(total.output_tokens, 10);
    assert.equal(total.cache_read_tokens, 1);
    assert.equal(total.cache_write_tokens, 2);
    assert.equal(total.reasoning_tokens, 3);
    assert.equal(total.total_tokens, 28, "step total 是单请求上下文，累加会重复计数");

    const texts = events.filter((event) => event.type === "item.text.delta");
    assert.equal(texts.length, 2);
  });

  it("reads snake_case usage the same way as camelCase", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root, "0.3.0-rc.3");
    plantHeadless(join(root, "node_modules", "@deepseek-ai", "dsh-headless"), "k2", "snake");
    writeSlots(dir.data, [{ id: "snake", root, dsh_home: dir.home }]);
    const line =
      '{"type":"status","phase":"step_end","usage":{"input_tokens":4,"output_tokens":5,"cache_read_tokens":6,"total_tokens":9}}\n' +
      '{"type":"final","sessionId":"s","reason":"stop","text":""}\n';
    const proc = fakeProcess({ stdout: [line] });
    const adapter = new DshAdapter({ dataDir: dir.data, spawnImpl: recordingSpawn(proc).spawn });
    const events = await collect(adapter.run(input()).events);
    const usages = events.filter((event) => event.type === "usage").map((event) => (event.data as { usage: Usage }).usage);
    assert.equal(usages[0]!.input_tokens, 4);
    assert.equal(usages[0]!.output_tokens, 5);
    assert.equal(usages[0]!.cache_read_tokens, 6);
    assert.equal(usages[0]!.total_tokens, 9);
    assert.equal(usages[1]!.final, true);
    assert.equal(usages[1]!.input_tokens, 4);
  });

  it("emits the final text when the turn never streamed one", async () => {
    const dir = scratch();
    const events = await collect(adapterWith(dir, fixture("final-only.ndjson")).run(input()).events);
    const text = events.find((event) => event.type === "item.text.delta");
    assert.equal((text!.data as { delta: string }).delta, "补上这句");
    assert.equal((text!.data as { item_id: string }).item_id, "turn-1:text:0");
  });

  it("skips non-json lines and still completes", async () => {
    const dir = scratch();
    const events = await collect(adapterWith(dir, fixture("bad-lines.ndjson")).run(input()).events);
    const types = events.map((event) => event.type);
    assert.deepEqual(types, ["harness.session", "item.text.delta", "adapter.unknown_event", "adapter.warning"]);
    assert.equal((events[1]!.data as { delta: string }).delta, "还能继续");
  });

  it("flushes queued events before throwing the error event", async () => {
    const dir = scratch();
    const run = adapterWith(dir, fixture("error.ndjson")).run(input());
    const seen: AdapterEvent[] = [];
    await assert.rejects(
      (async () => {
        for await (const event of run.events) seen.push(event);
      })(),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
        assert.equal(error.message.includes("sk-supersecretvalue"), false);
        assert.match(error.message, /\*\*\*/);
        return true;
      },
    );
    assert.deepEqual(
      seen.map((event) => event.type),
      ["harness.session", "item.reasoning.delta"],
    );
  });

  it("redacts a non-zero exit and never leaks the raw secret", async () => {
    const dir = scratch();
    const run = adapterWith(dir, '{"type":"status","phase":"turn_end"}\n', 3, "boom sk-supersecretvalue\n").run(input());
    await assert.rejects(
      () => collect(run.events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
        assert.match(error.message, /退出码 3/);
        assert.match(error.message, /退出码 3/);
        assert.equal(error.message.includes("sk-supersecretvalue"), false);
        return true;
      },
    );
  });

  it("maps a spawn ENOENT to not installed", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root, "0.3.0-rc.3");
    writeSlots(dir.data, [{ id: "only", root, dsh_home: dir.home }]);
    const error = Object.assign(new Error("spawn node ENOENT"), { code: "ENOENT" });
    const adapter = new DshAdapter({ dataDir: dir.data, spawnImpl: recordingSpawn(error).spawn });
    await assert.rejects(
      () => collect(adapter.run(input()).events),
      (caught: unknown) => caught instanceof NxcError && caught.code === ERROR_CODES.HARNESS_NOT_INSTALLED,
    );
  });

  it("throws AbortError when a hanging process is cancelled", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root, "0.3.0-rc.3");
    writeSlots(dir.data, [{ id: "only", root, dsh_home: dir.home }]);
    const proc = fakeProcess({ hang: true });
    const adapter = new DshAdapter({ dataDir: dir.data, spawnImpl: recordingSpawn(proc).spawn, platform: "linux" });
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

describe("dsh integration", () => {
  function slotApp(stdout: string, exitCode = 0): Promise<TestApp> {
    const dir = scratch();
    const root = plantPackage(dir.root, "0.3.0-rc.3");
    writeSlots(dir.data, [{ id: "dsh-0.3.0-rc.3", label: "DSH 0.3", root, dsh_home: dir.home }]);
    const proc = () => fakeProcess({ stdout: [stdout], exitCode });
    const promise = boot([new DshAdapter({ dataDir: dir.data, spawnImpl: proc })]).then((app) => {
      apps.push(app);
      return app;
    });
    return promise;
  }

  it("runs a turn to succeeded through the http api", async () => {
    const app = await slotApp(fixture("success.ndjson"));
    const created = await api(app, "POST", "/api/v1/sessions", {
      body: { harness: "dsh", harness_slot: "dsh-0.3.0-rc.3" },
    });
    assert.equal(created.status, 201);
    const session = sessionOf(created.json);
    const sent = await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "查一下" } });
    assert.equal(sent.status, 202);
    await waitIdle(app, session.id);

    const page = await api(app, "GET", `/api/v1/events?session_id=${session.id}`);
    const events = (page.json as { events: { type: string; data: { status?: string } }[] }).events;
    assert.ok(events.some((event) => event.type === "item.tool_call"));
    const completed = events.find((event) => event.type === "turn.completed");
    assert.equal(completed!.data.status, "succeeded");
  });

  it("marks the turn failed on an error fixture without crashing", async () => {
    const app = await slotApp(fixture("error.ndjson"), 1);
    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "dsh" } });
    const session = sessionOf(created.json);
    await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: "炸" } });
    await waitIdle(app, session.id);

    const page = await api(app, "GET", `/api/v1/events?session_id=${session.id}`);
    const completed = (
      page.json as { events: { type: string; data: { status?: string; error?: { code: string } } }[] }
    ).events.find((event) => event.type === "turn.completed");
    assert.equal(completed!.data.status, "failed");
    assert.equal(completed!.data.error!.code, ERROR_CODES.HARNESS_EXEC_FAILED);
    assert.equal((await api(app, "GET", "/api/v1/health")).status, 200);
  });

  it("lists mock, cc-haha and a not_installed dsh by default", async () => {
    const app = await boot();
    apps.push(app);
    const res = await api(app, "GET", "/api/v1/harnesses");
    const harnesses = (res.json as { harnesses: { id: string; availability: string; unavailable_reason: string | null }[] })
      .harnesses;
    assert.deepEqual(
      harnesses.map((item) => item.id),
      ["mock", "cc-haha", "dsh", "mcode", "antigravity", "claude-code", "codex", "hermes"],
    );
    const dsh = harnesses.find((item) => item.id === "dsh")!;
    assert.equal(dsh.availability, "not_installed");
    assert.match(dsh.unavailable_reason ?? "", /DSH|槽位/);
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
