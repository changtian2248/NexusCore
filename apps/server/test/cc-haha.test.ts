import assert from "node:assert/strict";
import { existsSync, chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES, NxcError, type AdapterEvent, type AdapterRunInput } from "@nexuscore/contracts";
import { CcHahaAdapter, fakeProcess, type SpawnImpl } from "../src/adapters/cc-haha.js";
import { defaultAdapters } from "../src/adapters/index.js";
import { api, boot, sessionOf, type TestApp } from "./support.js";

const fixtureDir = join(import.meta.dirname, "..", "..", "test", "fixtures", "cc-haha");
const apps: TestApp[] = [];

after(async () => {
  for (const app of apps) await app.close();
});

function scratch(): { home: string; data: string; ccHome: string; work: string } {
  const root = mkdtempSync(join(tmpdir(), "cc-haha-"));
  const home = join(root, "home");
  const data = join(root, "data");
  const work = join(root, "work");
  const ccHome = join(home, ".local", "share", "cc-haha-cli");
  mkdirSync(ccHome, { recursive: true });
  mkdirSync(data, { recursive: true });
  mkdirSync(work, { recursive: true });
  return { home, data, ccHome, work };
}

function touch(path: string, body = "x"): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755); // A10：sidecar/入口要有可执行位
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
  calls: { command: string; args: readonly string[]; cwd: unknown }[];
} {
  const calls: { command: string; args: readonly string[]; cwd: unknown }[] = [];
  const spawn: SpawnImpl = (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd });
    if (script instanceof Error) throw script;
    return script;
  };
  return { spawn, calls };
}

describe("cc-haha describe", () => {
  it("is ready when the sidecar and an oauth file exist, and never spawns", async () => {
    const dir = scratch();
    let spawned = 0;
    touch(join(dir.ccHome, "claude-sidecar-x86_64-unknown-linux-gnu"), "exe");
    touch(join(dir.home, ".claude", "cc-haha", "grok-oauth.json"), "{}");
    const adapter = new CcHahaAdapter({
      homeDir: dir.home,
      ccHome: dir.ccHome,
      dataDir: dir.data,
      platform: "linux", arch: "x64", dpkgStatusPath: null, envPath: "",
      spawnImpl: () => {
        spawned += 1;
        throw new Error("describe 不应启动进程");
      },
    });
    const descriptor = await adapter.describe();
    assert.equal(spawned, 0);
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.availability, "unverified");
    assert.equal(descriptor.auth_state, "configured");
    assert.equal(descriptor.version, null);
    assert.deepEqual(descriptor.models, [], "包内不许再塞写死的 grok 默认");
    assert.equal(descriptor.capabilities.slots, false);
    assert.deepEqual(descriptor.capabilities.efforts, ["low", "medium", "high", "xhigh", "max", "ultracode"]);
  });

  it("reports not_installed when neither sidecar nor shim exists", async () => {
    const dir = scratch();
    const adapter = new CcHahaAdapter({ homeDir: dir.home, ccHome: dir.ccHome, dataDir: dir.data, platform: "linux", arch: "x64", dpkgStatusPath: null, envPath: "", systemDirs: [] });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, false);
    assert.equal(descriptor.availability, "not_installed");
    assert.match(descriptor.unavailable_reason ?? "", /没找到 cc-haha/);
  });

  it("reports not_configured when the exe exists but no login file does", async () => {
    const dir = scratch();
    touch(join(dir.ccHome, "claude-sidecar-x86_64-unknown-linux-gnu"));
    const adapter = new CcHahaAdapter({ homeDir: dir.home, ccHome: dir.ccHome, dataDir: dir.data, platform: "linux", arch: "x64", dpkgStatusPath: null, envPath: "", systemDirs: [] });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.auth_state, "missing");
    assert.equal(descriptor.availability, "not_configured");
    assert.equal(descriptor.unavailable_reason, "未发现 cc-haha 的登录/供应商配置");
  });

  it("treats providers.json alone as configured", async () => {
    const dir = scratch();
    touch(join(dir.home, ".local", "bin", "cc-haha.cmd"));
    touch(join(dir.home, ".claude", "cc-haha", "providers.json"), "{}");
    const adapter = new CcHahaAdapter({ homeDir: dir.home, ccHome: dir.ccHome, dataDir: dir.data, platform: "win32", envPath: "" });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.availability, "unverified");
  });
});

describe("cc-haha argv", () => {
  function ready(dir: ReturnType<typeof scratch>, spawn: SpawnImpl): CcHahaAdapter {
    touch(join(dir.ccHome, "claude-sidecar-x86_64-unknown-linux-gnu"));
    touch(join(dir.home, ".claude", "cc-haha", "grok-oauth.json"));
    return new CcHahaAdapter({
      homeDir: dir.home,
      ccHome: dir.ccHome,
      dataDir: dir.data,
      // 不注入 platform：假 sidecar 是宿主文件系统上的 .exe，注入 linux 时
      // Windows CI 上可执行位恒为零、探测不到它（detect.ts 早写过这条）。
      spawnImpl: spawn,
    });
  }

  it("builds the verified flag order, including resume and optional flags", async () => {
    const dir = scratch();
    const rec = recordingSpawn(fakeProcess({ stdout: ['{"type":"result","is_error":false}\n'] }));
    let snapshot: Record<string, unknown> | null = null;
    let seenPath = "";
    const adapter = ready(dir, (command, args, options) => {
      // 文件用完即删，所以只能在 spawn 的这一刻同步读快照。
      const index = args.indexOf("--settings");
      if (index >= 0) {
        seenPath = args[index + 1]!;
        snapshot = JSON.parse(readFileSync(seenPath, "utf8")) as Record<string, unknown>;
      }
      return rec.spawn(command, args, options);
    });
    await collect(
      adapter.run(
        input({
          text: "列一下",
          harness_session_id: "sess-9",
          model: null,
          effort: "high",
          permission_mode: "plan",
          workspace_path: dir.data,
        }),
      ).events,
    );
    const call = rec.calls[0]!;
    assert.equal(call.command, join(dir.ccHome, "claude-sidecar-x86_64-unknown-linux-gnu"));
    // A13：没选供应商也没选模型，argv 里就不许出现 --model 和
    // --settings。旧代码在这里强制 grok-4.7 + 7899 代理，用户在
    // cc-haha 里配的其他供应商全部失效。
    assert.deepEqual([...call.args], [
      "cli",
      "--app-root",
      dir.ccHome,
      "--resume",
      "sess-9",
      "-p",
      "--effort",
      "high",
      "--permission-mode",
      "plan",
      "--verbose",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
    ]);
    assert.equal(call.cwd, dir.data);
    assert.equal(snapshot, null);
  });

  it("explicit Grok model takes the Grok channel, without a hard-coded proxy", async () => {
    const dir = scratch();
    let snapshot: Record<string, unknown> | null = null;
    let seenPath = "";
    const adapter = ready(dir, (_command, args) => {
      const index = args.indexOf("--settings");
      seenPath = args[index + 1]!;
      snapshot = JSON.parse(readFileSync(seenPath, "utf8")) as Record<string, unknown>;
      return fakeProcess({ stdout: ['{"type":"result","is_error":false}\n'] });
    });
    await collect(adapter.run(input({ model: "grok-4.7", workspace_path: dir.data })).events);
    const written = snapshot as unknown as Record<string, unknown>;
    const env = written["env"] as Record<string, string>;
    assert.equal(written["model"], "grok-4.7");
    assert.equal(written["providerEnvOwner"], "grok-official");
    assert.equal(env["CC_HAHA_OPENAI_OAUTH_PROVIDER"], "0");
    assert.equal(env["CC_HAHA_GROK_OAUTH_PROVIDER"], "1");
    assert.equal(env["GROK_OAUTH_FILE"], join(dir.home, ".claude", "cc-haha", "grok-oauth.json"));
    assert.equal(env["CC_HAHA_GROK_OFFICIAL_PROXY_URL"], undefined, "7899 是那台机器的代理，不许当默认");
    assert.equal(env["ANTHROPIC_MODEL"], "grok-4.7");
    assert.equal(existsSync(seenPath), false);
  });

  it("uses a custom grok proxy url and the requested model, then deletes the settings file", async () => {
    const dir = scratch();
    let snapshot: Record<string, unknown> | null = null;
    let seenPath = "";
    const adapter = new CcHahaAdapter({
      homeDir: dir.home,
      ccHome: dir.ccHome,
      dataDir: dir.data,
      // 不注入 platform：假 sidecar 是宿主文件系统上的 .exe，注入 linux 时
      // Windows CI 上可执行位恒为零、探测不到它（detect.ts 早写过这条）。
      grokProxyUrl: "http://127.0.0.1:7999",
      spawnImpl: (_command, args) => {
        const index = args.indexOf("--settings");
        seenPath = args[index + 1]!;
        snapshot = JSON.parse(readFileSync(seenPath, "utf8")) as Record<string, unknown>;
        return fakeProcess({ stdout: ['{"type":"result","is_error":false}\n'] });
      },
    });
    touch(join(dir.ccHome, "claude-sidecar-x86_64-unknown-linux-gnu"));
    touch(join(dir.home, ".claude", "cc-haha", "grok-oauth.json"));
    await collect(adapter.run(input({ model: "grok-4.6", workspace_path: dir.data })).events);
    const written = snapshot as unknown as Record<string, unknown>;
    const env = written["env"] as Record<string, string>;
    assert.equal(written["model"], "grok-4.6");
    assert.equal(env["ANTHROPIC_MODEL"], "grok-4.6");
    assert.equal(env["CC_HAHA_GROK_OFFICIAL_PROXY_URL"], "http://127.0.0.1:7999");
    assert.equal(existsSync(seenPath), false);
  });

  it("removes the settings file even when spawn fails synchronously", async () => {
    const dir = scratch();
    let seenPath = "";
    const adapter = ready(dir, (_command, args) => {
      seenPath = args[args.indexOf("--settings") + 1]!;
      throw new Error("boom");
    });
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: dir.data, model: "grok-4.7" })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_RUNTIME_BROKEN);
        return true;
      },
    );
    assert.ok(seenPath !== "");
    assert.equal(existsSync(seenPath), false);
  });

  it("sends an overlong prompt over stdin, never argv or an @ file", async () => {
    const dir = scratch();
    const rec = recordingSpawn(fakeProcess({ stdout: ['{"type":"result","is_error":false}\n'] }));
    const adapter = ready(dir, rec.spawn);
    const text = "长".repeat(16_001);
    await collect(adapter.run(input({ text, workspace_path: dir.data })).events);
    assert.equal(rec.calls[0]!.args.some((a) => a.startsWith("@") || a.includes("长长")), false);
  });

  it("falls back to the shim without a cli prefix", async () => {
    const dir = scratch();
    const shim = join(dir.home, ".local", "bin", "cc-haha.cmd");
    touch(shim);
    touch(join(dir.home, ".claude", "cc-haha", "providers.json"));
    const rec = recordingSpawn(fakeProcess({ stdout: ['{"type":"result","is_error":false}\n'] }));
    const adapter = new CcHahaAdapter({
      homeDir: dir.home,
      ccHome: dir.ccHome,
      dataDir: dir.data,
      platform: "win32", // A10：.cmd shim 是 Windows 形态
      envPath: "",
      spawnImpl: rec.spawn,
    });
    await collect(adapter.run(input({ workspace_path: dir.data, model: "grok-4.7" })).events);
    // .cmd shim 直接 spawn 在 Windows 上起不来，必须经 cmd.exe。
    assert.match(rec.calls[0]!.command, /cmd\.exe$/);
    assert.deepEqual(rec.calls[0]!.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.equal(rec.calls[0]!.args.join(" ").includes("你好"), false);
    assert.equal(rec.calls[0]!.args.join(" ").includes(shim), true);
  });

  it("rejects a workspace path that is not a directory", async () => {
    const dir = scratch();
    const missing = join(dir.data, "nope");
    const adapter = ready(dir, () => {
      throw new Error("不应启动");
    });
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: missing })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_BAD_WORKSPACE);
        assert.match(error.message, /工作目录不存在/);
        return true;
      },
    );
  });
});

describe("cc-haha stream", () => {
  function adapterFor(stdout: string, stderr = "", exitCode = 0): { adapter: CcHahaAdapter; work: string } {
    const dir = scratch();
    touch(join(dir.ccHome, "claude-sidecar-x86_64-unknown-linux-gnu"));
    touch(join(dir.home, ".claude", "cc-haha", "grok-oauth.json"));
    return {
      work: dir.work,
      adapter: new CcHahaAdapter({
        homeDir: dir.home,
        ccHome: dir.ccHome,
        dataDir: dir.data,
        // 不注入 platform：假 sidecar 是宿主文件系统上的 .exe，注入 linux 时
        // Windows CI 上可执行位恒为零、探测不到它（detect.ts 早写过这条）。
        spawnImpl: () => fakeProcess({ stdout: [stdout], stderr: [stderr], exitCode }),
      }),
    };
  }

  it("maps a fixture into session, text, reasoning, tool and usage", async () => {
    const stdout = readFileSync(join(fixtureDir, "success.ndjson"), "utf8");
    const { adapter, work } = adapterFor(stdout);
    const events = await collect(adapter.run(input({ workspace_path: work })).events);
    assert.deepEqual(
      events.map((event) => event.type),
      [
        "harness.session",
        "item.reasoning.delta",
        "item.reasoning.delta",
        "item.text.delta",
        "item.text.delta",
        "item.tool_call",
        "item.tool_result",
        "usage",
        "adapter.warning",
      ],
    );
    const session = dataOf(events[0]);
    const reasoning = dataOf(events[1]);
    const text = dataOf(events[3]);
    const call = dataOf(events[5]);
    const result = dataOf(events[6]);
    const usage = dataOf(events[7])["usage"] as Record<string, unknown>;
    assert.equal(session["harness_session_id"], "sess-fixture-1");
    assert.equal(reasoning["item_id"], "turn-1:reasoning:0");
    assert.equal([1,2].map((i)=>dataOf(events[i])["delta"]).join(""), "先看目录。", "增量逐片出，整段 assistant 不许再重复一遍");
    assert.equal([3,4].map((i)=>dataOf(events[i])["delta"]).join(""), "我来列一下。");
    assert.equal(text["item_id"], dataOf(events[4])["item_id"]);
    assert.equal(call["call_id"], "call_1");
    assert.equal(call["tool"], "bash");
    assert.deepEqual(call["input"], { command: "ls" });
    assert.equal(result["status"], "ok");
    assert.equal(result["output"], "a.txt\nb.txt");
    assert.equal(result["error"], null);
    assert.equal(usage.input_tokens, 11);
    assert.equal(usage.output_tokens, 7);
    assert.equal(usage.cache_read_tokens, 3);
    assert.equal(usage.cache_write_tokens, 2);
    assert.equal(usage.reasoning_tokens, null);
    assert.equal(usage.total_tokens, 23);
    assert.equal(usage.source, "provider");
    assert.equal(usage.final, true);
  });

  it("prefers an explicit provider total_tokens over the component sum", async () => {
    const stdout =
      '{"type":"result","session_id":"sess-inline-1","result":"ok","is_error":false,"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":999}}\n';
    const { adapter, work } = adapterFor(stdout);
    const events = await collect(adapter.run(input({ workspace_path: work })).events);
    const usageEvent = events.find((event) => event.type === "usage");
    const usage = dataOf(usageEvent)["usage"] as Record<string, unknown>;
    assert.equal(usage.input_tokens, 10);
    assert.equal(usage.output_tokens, 5);
    assert.equal(usage.total_tokens, 999);
  });

  it("sums components when total_tokens is missing and stays null when all are missing", async () => {
    const withParts =
      '{"type":"result","session_id":"sess-inline-2","result":"ok","is_error":false,"usage":{"input_tokens":10,"output_tokens":5}}\n';
    const first = adapterFor(withParts);
    const firstEvents = await collect(first.adapter.run(input({ workspace_path: first.work })).events);
    const firstUsage = dataOf(firstEvents.find((event) => event.type === "usage"))["usage"] as Record<
      string,
      unknown
    >;
    assert.equal(firstUsage.total_tokens, 15);

    const empty = '{"type":"result","session_id":"sess-inline-3","result":"ok","is_error":false,"usage":{}}\n';
    const second = adapterFor(empty);
    const secondEvents = await collect(second.adapter.run(input({ workspace_path: second.work })).events);
    const secondUsage = dataOf(secondEvents.find((event) => event.type === "usage"))["usage"] as Record<
      string,
      unknown
    >;
    assert.equal(secondUsage.total_tokens, null);
  });

  it("emits usage and then throws when result.is_error", async () => {
    const stdout = readFileSync(join(fixtureDir, "error-with-usage.ndjson"), "utf8");
    const { adapter, work } = adapterFor(stdout);
    const run = adapter.run(input({ workspace_path: work }));
    const seen: AdapterEvent[] = [];
    await assert.rejects(
      (async () => {
        for await (const event of run.events) seen.push(event);
      })(),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_NOT_LOGGED_IN);
        assert.equal(error.message.includes("sk-"), false);
        assert.match(error.message, /Not logged in/);
        return true;
      },
    );
    assert.ok(seen.some((event) => event.type === "usage"));
  });

  it("redacts secrets from a non-zero exit's stderr", async () => {
    const stderr = readFileSync(join(fixtureDir, "stderr-secret.txt"), "utf8");
    const { adapter, work } = adapterFor("not json\n", stderr, 2);
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: work })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_EXEC_FAILED);
        assert.match(error.message, /退出码 2/);
        assert.equal(error.message.includes("sk-supersecretkey"), false);
        assert.equal(error.message.includes("eyJhbGciOi"), false);
        assert.equal(error.message.includes("deadbeefdeadbeef"), false);
        assert.match(error.message, /\*\*\*/);
        return true;
      },
    );
  });

  it("maps spawn ENOENT to not installed", async () => {
    const dir = scratch();
    touch(join(dir.ccHome, "claude-sidecar-x86_64-unknown-linux-gnu"));
    touch(join(dir.home, ".claude", "cc-haha", "grok-oauth.json"));
    const error = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    const adapter = new CcHahaAdapter({
      homeDir: dir.home,
      ccHome: dir.ccHome,
      dataDir: dir.data,
      spawnImpl: () => {
        throw error;
      },
    });
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: dir.data })).events),
      (caught: unknown) => {
        assert.ok(caught instanceof NxcError);
        assert.equal(caught.code, ERROR_CODES.HARNESS_NOT_INSTALLED);
        return true;
      },
    );
  });
});

describe("cc-haha cancel", () => {
  it("ends the generator with AbortError and does not succeed", async () => {
    const dir = scratch();
    touch(join(dir.ccHome, "claude-sidecar-x86_64-unknown-linux-gnu"));
    touch(join(dir.home, ".claude", "cc-haha", "grok-oauth.json"));
    const proc = fakeProcess({ hang: true });
    const adapter = new CcHahaAdapter({
      homeDir: dir.home,
      ccHome: dir.ccHome,
      dataDir: dir.data,
      // 不注入 platform：假 sidecar 是宿主文件系统上的 .exe，注入 linux 时
      // Windows CI 上可执行位恒为零、探测不到它（detect.ts 早写过这条）。
      spawnImpl: () => proc,
    });
    const run = adapter.run(input({ workspace_path: dir.data }));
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

describe("cc-haha through the app", () => {
  function appAdapter(stdout: string, exitCode = 0): { adapter: CcHahaAdapter; dir: string } {
    const dir = scratch();
    touch(join(dir.ccHome, "claude-sidecar-x86_64-unknown-linux-gnu"));
    touch(join(dir.home, ".claude", "cc-haha", "grok-oauth.json"));
    const adapter = new CcHahaAdapter({
      homeDir: dir.home,
      ccHome: dir.ccHome,
      dataDir: dir.data,
      // 不注入 platform：假 sidecar 是宿主文件系统上的 .exe，注入 linux 时
      // Windows CI 上可执行位恒为零、探测不到它（detect.ts 早写过这条）。
      spawnImpl: () => fakeProcess({ stdout: [stdout], exitCode }),
    });
    return { adapter, dir: dir.data };
  }

  it("runs a message to turn.completed succeeded", async () => {
    const stdout = readFileSync(join(fixtureDir, "success.ndjson"), "utf8");
    const { adapter } = appAdapter(stdout);
    const app = await boot([adapter]);
    apps.push(app);
    const created = await api(app, "POST", "/api/v1/sessions", {
      body: { harness: "cc-haha", title: "夹具" },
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
    const stdout = readFileSync(join(fixtureDir, "error-with-usage.ndjson"), "utf8");
    const { adapter } = appAdapter(stdout, 1);
    const app = await boot([adapter]);
    apps.push(app);
    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "cc-haha" } });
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

  it("lists mock, cc-haha, dsh, mcode and antigravity from the default registry", async () => {
    const app = await boot();
    apps.push(app);
    const res = await api(app, "GET", "/api/v1/harnesses");
    const harnesses = (res.json as { harnesses: { id: string }[] }).harnesses;
    const ids = harnesses.map((item) => item.id).sort();
    assert.deepEqual(ids, ["antigravity", "cc-haha", "claude-code", "codex", "dsh", "hermes", "mcode", "mock"]);
  });

  it("passes the configured dataDir to the cc-haha adapter in the default registry", () => {
    const dir = scratch();
    const adapters = defaultAdapters(dir.data);
    const cc = adapters.find((a) => a.id === "cc-haha");
    assert.ok(cc);
    const internal = cc as unknown as { dataDirOf: () => string };
    assert.equal(internal.dataDirOf(), dir.data);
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
