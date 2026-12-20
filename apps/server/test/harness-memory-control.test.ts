// CT3-BE-06：NM2 真实 harness 受管注入 + 关闭原生记忆 + 注入 manifest + D-042 运行时隔离。
// 只用假进程 / 假 app-server / 临时目录，绝不调用真实 cc-haha、codex、模型或网络。
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  memoryInjectionSchema,
  type AdapterEvent,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
  type HarnessDescriptor,
  type MemoryInjection,
  type NxmCreateMemoryEntryBody,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { CcHahaAdapter, fakeProcess, type SpawnImpl } from "../src/adapters/cc-haha.js";
import { CodexAdapter, CODEX_MEMORY_OFF_FLAGS, fakeAppServer, type CodexSpawnImpl } from "../src/adapters/codex.js";
import { defaultAdapters } from "../src/adapters/index.js";
import { Store, type ReviewRunRow } from "../src/db.js";
import {
  appendInjectionManifest,
  composeMemoryInjectionText,
  readInjectionManifest,
  sha256Hex,
  type InjectionManifestEntry,
} from "../src/memory/harness-control.js";
import { AdapterRegistry } from "../src/registry.js";
import { SessionRuntime } from "../src/runtime.js";

const TOKEN = "test-token";
const USER_SCOPE = "scope_user_default";
const roots: string[] = [];
const booted: AppHandle[] = [];

after(async () => {
  for (const app of booted) {
    try {
      await app.close();
    } catch {
      // 已显式关闭过。
    }
  }
  booted.length = 0;
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录仍被占用时不让清理拖垮整组。
    }
  }
});

function scratch(): { root: string; home: string; data: string; bin: string; work: string; ccHome: string } {
  const root = mkdtempSync(join(tmpdir(), "nxc-ct3-be06-"));
  roots.push(root);
  const home = join(root, "home");
  const data = join(root, "data");
  const bin = join(root, "bin");
  const work = join(root, "work");
  const ccHome = join(home, ".local", "share", "cc-haha-cli");
  for (const dir of [home, data, bin, work, ccHome]) mkdirSync(dir, { recursive: true });
  return { root, home, data, bin, work, ccHome };
}

function touch(path: string, body = "x"): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755); // A10：Linux 探测认可执行位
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

function injection(over: Partial<MemoryInjection> = {}): MemoryInjection {
  return memoryInjectionSchema.parse({
    session_id: "sess-1",
    scopes: [],
    instruction_template: "【NexusMemory】本会话长期记忆由 NexusCore 统一托管。",
    index_text: "## 用户 (user:scope_user_default)\n- 记住：咖啡不加糖",
    token_estimate: 42,
    truncated: false,
    memory_enabled: true,
    read_only: false,
    degradation_labels: [],
    generated_at: "2026-01-07T12:00:00.000Z",
    ...over,
  });
}

async function collect(events: AsyncIterable<AdapterEvent>): Promise<AdapterEvent[]> {
  const out: AdapterEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

const HEX64 = /^[0-9a-f]{64}$/;

// ── 1/2：纯函数与 manifest ────────────────────────────────────────────────

describe("harness-control 纯函数", () => {
  it("1. composeMemoryInjectionText / sha256Hex", () => {
    const enabled = injection();
    const text = composeMemoryInjectionText(enabled);
    assert.ok(text.includes(enabled.instruction_template.trim()));
    assert.ok(text.includes("## NexusMemory 索引"));
    assert.ok(text.includes(enabled.index_text.trim()));

    const reviewer = injection({ memory_enabled: false, index_text: "不该出现的索引", read_only: true });
    const reviewerText = composeMemoryInjectionText(reviewer);
    assert.equal(reviewerText, reviewer.instruction_template.trim());
    assert.ok(!reviewerText.includes("不该出现的索引"));

    const off = injection({ memory_enabled: false, instruction_template: "", index_text: "也不该出现" });
    assert.equal(composeMemoryInjectionText(off), "");

    const hash = sha256Hex("NexusMemory");
    assert.match(hash, HEX64);
    assert.equal(hash, sha256Hex("NexusMemory"));
    assert.notEqual(hash, sha256Hex("nexusmemory"));
  });

  it("2. manifest 读写：不存在回退空、两次追加保留字段、损坏回退空", () => {
    const dir = scratch();
    assert.deepEqual(readInjectionManifest(dir.data), { version: 2, entries: [] });

    const entry: InjectionManifestEntry = {
      id: "",
      adapter: "cc-haha",
      adapter_version: null,
      profile: null,
      session_id: "sess-1",
      method: "managed_temp_settings",
      target_paths: [],
      original_hash: null,
      generated_hash: sha256Hex("a"),
      injection_sha256: null,
      template_sha256: null,
      index_sha256: null,
      disabled_switches: [],
      isolation: { mechanism: "none", path: null, user_global_config_untouched: true },
      global_config_touched: false,
      restore_action: { kind: "ephemeral", note: "测试" },
      applied_at: "2026-01-07T12:00:00.000Z",
    };
    const file = appendInjectionManifest(dir.data, { ...entry, adapter: "codex" });
    appendInjectionManifest(dir.data, entry);
    assert.equal(file, join(dir.data, "memory", "injection-manifest.jsonl"));
    assert.ok(existsSync(file));
    const read = readInjectionManifest(dir.data);
    assert.equal(read.version, 2);
    assert.equal(read.entries.length, 2);
    assert.equal(read.entries[0]!.adapter, "codex");
    assert.equal(read.entries[1]!.adapter, "cc-haha");
    assert.equal(read.entries[1]!.generated_hash, entry.generated_hash);

    // C10：JSONL 坏一行只跳那一行，不让整个回滚能力消失。
    writeFileSync(file, "{ not json\n", "utf8");
    assert.deepEqual(readInjectionManifest(dir.data), { version: 2, entries: [] });
  });
});

// ── 3/4/5/13：cc-haha ─────────────────────────────────────────────────────

interface CcCall {
  args: readonly string[];
  env: NodeJS.ProcessEnv | undefined;
  settings: Record<string, unknown> | null;
  settingsPath: string;
  proc: ReturnType<typeof fakeProcess>;
}

function ccAdapter(
  dir: ReturnType<typeof scratch>,
  over: { isolatedConfigDir?: string } = {},
): { adapter: CcHahaAdapter; calls: CcCall[] } {
  touch(join(dir.ccHome, "claude-sidecar-x86_64-pc-windows-msvc.exe"));
  touch(join(dir.home, ".claude", "cc-haha", "grok-oauth.json"));
  const calls: CcCall[] = [];
  const spawn: SpawnImpl = (_command, args, options) => {
    const index = args.indexOf("--settings");
    const settingsPath = args[index + 1]!;
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    const proc = fakeProcess({ stdout: ['{"type":"result","is_error":false}\n'] });
    calls.push({ args: [...args], env: options.env as NodeJS.ProcessEnv | undefined, settings, settingsPath, proc });
    return proc;
  };
  const adapter = new CcHahaAdapter({
    homeDir: dir.home,
    ccHome: dir.ccHome,
    dataDir: dir.data,
    platform: "linux",
    spawnImpl: spawn,
    ...over,
  });
  return { adapter, calls };
}

describe("cc-haha 受管注入与隔离", () => {
  it("3. memory_injection（enabled）：关闭原生记忆 + prompt 前缀 + manifest", async () => {
    const dir = scratch();
    const { adapter, calls } = ccAdapter(dir);
    const inj = injection();
    await collect(adapter.run(input({ workspace_path: dir.data, memory_injection: inj })).events);

    const call = calls[0]!;
    const settings = call.settings!;
    const env = settings["env"] as Record<string, string>;
    assert.equal(settings["autoMemoryEnabled"], false);
    assert.equal(settings["autoDreamEnabled"], false);
    assert.equal(env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"], "1");
    assert.equal(settings["providerEnvOwner"], "grok-official");
    assert.equal(settings["model"], "grok-4.7");
    assert.equal(env["CC_HAHA_GROK_OAUTH_PROVIDER"], "1");
    assert.equal(env["GROK_OAUTH_FILE"], join(dir.home, ".claude", "cc-haha", "grok-oauth.json"));

    const prompt = call.proc.stdinText;
    assert.ok(prompt.startsWith(inj.instruction_template.trim()));
    assert.ok(prompt.includes(inj.index_text.trim()));
    assert.ok(prompt.includes("你好"));
    assert.equal(existsSync(call.settingsPath), false);

    const entries = readInjectionManifest(dir.data).entries;
    assert.equal(entries.length, 1);
    const entry = entries[0]!;
    assert.equal(entry.adapter, "cc-haha");
    assert.equal(entry.global_config_touched, false);
    assert.match(entry.generated_hash, HEX64);
    assert.equal(entry.injection_sha256, sha256Hex(composeMemoryInjectionText(inj)));
    assert.equal(entry.disabled_switches.length, 3);
    assert.equal(entry.original_hash, null);
    assert.equal(entry.isolation.mechanism, "none");
    assert.equal(entry.method, "managed_temp_settings+prompt_prefix");
  });

  it("4. memory_injection（完全关闭）：prompt 不变、开关仍写、manifest 无注入哈希", async () => {
    const dir = scratch();
    const { adapter, calls } = ccAdapter(dir);
    const inj = injection({ memory_enabled: false, instruction_template: "", index_text: "" });
    await collect(adapter.run(input({ workspace_path: dir.data, memory_injection: inj })).events);

    const call = calls[0]!;
    const prompt = call.proc.stdinText;
    assert.equal(prompt, "你好");
    const settings = call.settings!;
    const env = settings["env"] as Record<string, string>;
    assert.equal(settings["autoMemoryEnabled"], false);
    assert.equal(settings["autoDreamEnabled"], false);
    assert.equal(env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"], "1");

    const entry = readInjectionManifest(dir.data).entries[0]!;
    assert.equal(entry.injection_sha256, null);
    assert.equal(entry.method, "managed_temp_settings");
  });

  it("5. 不传 memory_injection 且不传隔离目录：与旧行为一致、不写 manifest", async () => {
    const dir = scratch();
    const { adapter, calls } = ccAdapter(dir);
    await collect(adapter.run(input({ workspace_path: dir.data })).events);

    const call = calls[0]!;
    const settings = call.settings!;
    const env = settings["env"] as Record<string, string>;
    assert.equal(settings["autoMemoryEnabled"], undefined);
    assert.equal(settings["autoDreamEnabled"], undefined);
    assert.equal(env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"], undefined);
    // A4：env 不再是 process.env 本身。旧断言保的是「服务端令牌递给模型」这个 bug。
    assert.notEqual(call.env, process.env);
    assert.equal(call.env?.["CLAUDE_CONFIG_DIR"], undefined);
    assert.equal(call.env?.["NEXUSCORE_AUTH_TOKEN"], undefined);
    assert.equal(call.env?.["PATH"], process.env["PATH"]);
    assert.equal(call.proc.stdinText, "你好");
    assert.equal(existsSync(join(dir.data, "memory", "injection-manifest.jsonl")), false);
  });

  it("13. isolatedConfigDir（无注入）：spawn env 隔离 + manifest 记录隔离", async () => {
    const dir = scratch();
    const isolated = join(dir.data, "harness", "cc-haha", "home");
    const { adapter, calls } = ccAdapter(dir, { isolatedConfigDir: isolated });
    await collect(adapter.run(input({ workspace_path: dir.data })).events);

    const call = calls[0]!;
    assert.equal(call.env?.["CLAUDE_CONFIG_DIR"], isolated);
    assert.equal(call.env?.["PATH"], process.env["PATH"]);
    assert.equal(statSync(isolated).isDirectory(), true);

    const settings = call.settings!;
    const env = settings["env"] as Record<string, string>;
    assert.equal(settings["autoMemoryEnabled"], undefined);
    assert.equal(env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"], undefined);
    assert.equal(env["CLAUDE_CONFIG_DIR"], undefined);
    assert.equal(call.proc.stdinText, "你好");

    const entry = readInjectionManifest(dir.data).entries[0]!;
    assert.equal(entry.adapter, "cc-haha");
    assert.equal(entry.method, "managed_config_dir");
    assert.equal(entry.isolation.mechanism, "managed_config_dir");
    assert.equal(entry.isolation.path, isolated);
    assert.equal(entry.isolation.user_global_config_untouched, true);
    assert.deepEqual(entry.disabled_switches, []);
    assert.equal(entry.injection_sha256, null);
  });
});

// ── 6/7/8/14/15：codex ────────────────────────────────────────────────────

interface CodexCall {
  args: readonly string[];
  env: NodeJS.ProcessEnv | undefined;
}

function codexAdapter(
  dir: ReturnType<typeof scratch>,
  over: { isolatedHome?: string; codexHome?: string } = {},
): { adapter: CodexAdapter; calls: CodexCall[]; proc: ReturnType<typeof fakeAppServer> } {
  const exe = join(dir.bin, "codex.exe");
  touch(exe);
  const proc = fakeAppServer({
    notifications: [{ method: "turn/completed", params: { turn: { status: "completed" } } }],
    threadId: "thread-1",
  });
  const calls: CodexCall[] = [];
  const spawn: CodexSpawnImpl = (_command, args, options) => {
    calls.push({ args: [...args], env: options.env as NodeJS.ProcessEnv | undefined });
    return proc;
  };
  const adapter = new CodexAdapter({
    homeDir: dir.home,
    dataDir: dir.data,
    exePath: exe,
    envPath: "",
    env: {},
    platform: "linux",
    spawnImpl: spawn,
    ...over,
  });
  return { adapter, calls, proc };
}

function sentRequests(proc: { sent: string[] }): { method: string; params: Record<string, unknown> }[] {
  return proc.sent
    .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> })
    .filter((message) => typeof message.method === "string")
    .map((message) => ({ method: message.method!, params: message.params ?? {} }));
}

describe("codex 受管注入与隔离", () => {
  it("6. memory_injection（enabled）：启动开关 + developerInstructions + manifest", async () => {
    const dir = scratch();
    const { adapter, calls, proc } = codexAdapter(dir);
    const inj = injection();
    await collect(adapter.run(input({ workspace_path: dir.work, memory_injection: inj })).events);

    // C10：完整旗表（共享常量，少一面旗这里就红）。
    assert.deepEqual(calls[0]!.args, ["app-server", ...CODEX_MEMORY_OFF_FLAGS]);
    const requests = sentRequests(proc);
    const start = requests.find((item) => item.method === "thread/start")!;
    const developer = start.params["developerInstructions"];
    assert.equal(typeof developer, "string");
    assert.ok((developer as string).includes(inj.instruction_template.trim()));
    assert.ok((developer as string).includes(inj.index_text.trim()));
    assert.equal(start.params["baseInstructions"], undefined);
    const turn = requests.find((item) => item.method === "turn/start")!;
    const turnInput = turn.params["input"] as { text: string }[];
    assert.equal(turnInput[0]!.text, "你好");

    const entry = readInjectionManifest(dir.data).entries[0]!;
    assert.equal(entry.adapter, "codex");
    assert.equal(entry.disabled_switches.length, 5);
    assert.equal(entry.global_config_touched, false);
    assert.match(entry.generated_hash, HEX64);
    assert.equal(entry.isolation.mechanism, "none");
  });

  it("7. resume 带 memory_injection：走 thread/resume 且保留 threadId", async () => {
    const dir = scratch();
    const { adapter, proc } = codexAdapter(dir);
    const inj = injection();
    await collect(
      adapter.run(input({ workspace_path: dir.work, harness_session_id: "thread-prev", memory_injection: inj })).events,
    );
    const methods = sentRequests(proc).map((item) => item.method);
    assert.ok(methods.includes("thread/resume"));
    assert.ok(!methods.includes("thread/start"));
    const resume = sentRequests(proc).find((item) => item.method === "thread/resume")!;
    assert.equal(resume.params["threadId"], "thread-prev");
    assert.ok(String(resume.params["developerInstructions"]).includes(inj.index_text.trim()));
  });

  it("8. 不传 memory_injection 且不传 isolatedHome：args 严格等于 app-server、不写 manifest", async () => {
    const dir = scratch();
    const { adapter, calls, proc } = codexAdapter(dir);
    await collect(adapter.run(input({ workspace_path: dir.work })).events);
    assert.deepEqual(calls[0]!.args, ["app-server"]);
    const start = sentRequests(proc).find((item) => item.method === "thread/start")!;
    assert.equal(start.params["developerInstructions"], undefined);
    assert.equal(existsSync(join(dir.data, "memory", "injection-manifest.jsonl")), false);
  });

  it("14. isolatedHome（无注入）：忽略用户 ~/.codex 登录态 + CODEX_HOME 隔离 + manifest", async () => {
    const dir = scratch();
    const isolated = join(dir.data, "harness", "codex", "home");
    mkdirSync(isolated, { recursive: true });
    touch(join(dir.home, ".codex", "auth.json"), '{"token":"user-personal"}');
    const { adapter, calls } = codexAdapter(dir, { isolatedHome: isolated });

    const descriptor = await adapter.describe();
    assert.equal(descriptor.availability, "not_configured");
    assert.equal(descriptor.auth_state, "missing");
    // A6：不再让人自己去终端拼 CODEX_HOME=… codex login，设置里一键官方登录是主路径。
    assert.ok((descriptor.unavailable_reason ?? "").includes("官方登录"));
    assert.equal((descriptor.unavailable_reason ?? "").includes("CODEX_HOME="), false);

    await collect(adapter.run(input({ workspace_path: dir.work })).events);
    assert.equal(calls[0]!.env?.["CODEX_HOME"], isolated);
    assert.equal(statSync(isolated).isDirectory(), true);
    assert.deepEqual(calls[0]!.args, ["app-server"]);

    const entry = readInjectionManifest(dir.data).entries[0]!;
    assert.equal(entry.method, "managed_home");
    assert.equal(entry.isolation.mechanism, "managed_home");
    assert.equal(entry.isolation.path, isolated);
    assert.deepEqual(entry.disabled_switches, []);
  });

  it("15. isolatedHome + memory_injection：隔离优先于配置 + 注入哈希 + 受管登录后 ready", async () => {
    const dir = scratch();
    const isolated = join(dir.data, "harness", "codex", "home");
    mkdirSync(isolated, { recursive: true });
    touch(join(dir.data, "harness", "codex", "config.json"), JSON.stringify({ codex_home: join(dir.root, "cfg-home") }));
    const { adapter, calls } = codexAdapter(dir, { isolatedHome: isolated });
    const inj = injection();
    await collect(adapter.run(input({ workspace_path: dir.work, memory_injection: inj })).events);

    assert.equal(calls[0]!.env?.["CODEX_HOME"], isolated);
    const args = [...calls[0]!.args];
    assert.deepEqual(args.slice(-CODEX_MEMORY_OFF_FLAGS.length), [...CODEX_MEMORY_OFF_FLAGS]);

    const entry = readInjectionManifest(dir.data).entries[0]!;
    assert.equal(entry.method, "managed_launch_flags+developer_instructions");
    assert.equal(entry.disabled_switches.length, 5);
    assert.equal(entry.isolation.path, isolated);
    assert.equal(entry.injection_sha256, sha256Hex(composeMemoryInjectionText(inj)));

    touch(join(isolated, "auth.json"), '{"token":"managed"}');
    const descriptor = await adapter.describe();
    assert.equal(descriptor.availability, "unverified");
    assert.equal(descriptor.auth_state, "configured");
  });
});

// ── 16：默认注册表接线 ─────────────────────────────────────────────────────

describe("defaultAdapters 隔离接线", () => {
  it("16. cc-haha / codex 默认带受管隔离目录", () => {
    const dir = scratch();
    const adapters = defaultAdapters(dir.data);
    const cc = adapters.find((adapter) => adapter.id === "cc-haha") as unknown as { isolatedConfigDir?: string };
    const codex = adapters.find((adapter) => adapter.id === "codex") as unknown as { isolatedHome?: string };
    assert.equal(cc.isolatedConfigDir, join(dir.data, "harness", "cc-haha", "home"));
    assert.equal(codex.isolatedHome, join(dir.data, "harness", "codex", "home"));
  });
});

// ── 9/10/11/12：运行时接线 ─────────────────────────────────────────────────

class CapturingAdapter implements HarnessAdapter {
  readonly id = "capture";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  readonly inputs: AdapterRunInput[] = [];

  async describe(): Promise<HarnessDescriptor> {
    return {
      id: "capture",
      name: "capture",
      description: "测试用捕获适配器",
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
    const events = (async function* (): AsyncGenerator<AdapterEvent> {
      yield { type: "harness.session", data: { harness_session_id: "cap-1" } };
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:text:0`, delta: "ok" } };
    })();
    return { events, cancel: async () => undefined };
  }
}

async function waitTurn(runtime: SessionRuntime, sessionId: string): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const page = runtime.eventsPage(0, 500, sessionId);
    const done = page.events.find((event) => event.type === "turn.completed");
    if (done) return (done.data as { status: string }).status;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("轮次未结束");
}

async function bootApp(): Promise<{ app: AppHandle; base: string; capture: CapturingAdapter }> {
  const dir = mkdtempSync(join(tmpdir(), "nxc-ct3-be06-app-"));
  roots.push(dir);
  const capture = new CapturingAdapter();
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    [capture],
    { teams: { startWorker: false }, missions: { startWorker: false }, nxm: {} },
  );
  booted.push(app);
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return { app, base: `http://127.0.0.1:${address.port}`, capture };
}

function missionBody(): Record<string, unknown> {
  return {
    title: "CT3-BE-06 审查使命",
    purpose: "验证 reviewer 零记忆注入",
    objective: "跑通 prepareReview 与运行时注入",
    deadline: null,
    review_interval: null,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "strict_supervision",
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
  };
}

function entryBody(scopeId: string, overrides: Record<string, unknown> = {}): NxmCreateMemoryEntryBody {
  return {
    scope_id: scopeId,
    type: "project",
    title: "含 canary 的条目",
    summary: "用于零记忆 canary",
    body_md: "这条记忆正文里藏着 CANARY_SECRET_MEM 这个标记字符串。",
    tags: [],
    source_refs: [],
    ...overrides,
  } as unknown as NxmCreateMemoryEntryBody;
}

describe("运行时注入接线", () => {
  it("9. 普通会话注入：memory_injection 非空且轮次完成", async () => {
    const { app, capture } = await bootApp();
    const session = await app.runtime.createSession({ harness: "capture" });
    await app.runtime.postMessage(session.id, "你好");
    assert.equal(await waitTurn(app.runtime, session.id), "succeeded");

    const captured = capture.inputs[0]!.memory_injection;
    assert.ok(captured);
    assert.equal(captured!.session_id, session.id);
    assert.equal(captured!.memory_enabled, true);
    assert.ok(captured!.instruction_template.includes("NexusMemory"));
    assert.ok(!captured!.instruction_template.includes("{{"));
    assert.ok(Array.isArray(captured!.scopes));
  });

  it("10. reviewer 会话零记忆注入：不含 canary", async () => {
    const { app, base, capture } = await bootApp();
    app.memory.upsertEntry({ kind: "owner" }, entryBody(USER_SCOPE));

    const created = await fetch(`${base}/api/v1/missions`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(missionBody()),
    });
    assert.equal(created.status, 201);
    const missionId = ((await created.json()) as { mission: { id: string } }).mission.id;

    const run = await app.freshEyes.prepareReview(missionId, { harness_id: "capture", allow_downgrade: true, prepare_only: true });
    await app.runtime.postMessage(run.reviewer_session_id, "审查");
    assert.equal(await waitTurn(app.runtime, run.reviewer_session_id), "succeeded");

    const captured = capture.inputs[capture.inputs.length - 1]!.memory_injection;
    assert.ok(captured);
    assert.equal(captured!.memory_enabled, false);
    assert.equal(captured!.index_text, "");
    assert.ok(captured!.degradation_labels.includes("reviewer_no_memory"));
    assert.ok(!JSON.stringify(captured).includes("CANARY_SECRET_MEM"));
  });

  it("11. provider 异常降级：memory_unavailable 且轮次正常结束", async () => {
    const dir = scratch();
    const store = new Store(dir.data);
    const registry = new AdapterRegistry();
    const capture = new CapturingAdapter();
    registry.register(capture);
    const runtime = new SessionRuntime(store, registry, {
      memoryInjection: () => {
        throw new Error("memory down");
      },
    });
    try {
      const session = await runtime.createSession({ harness: "capture" });
      await runtime.postMessage(session.id, "你好");
      assert.equal(await waitTurn(runtime, session.id), "succeeded");
      const captured = capture.inputs[0]!.memory_injection;
      assert.ok(captured);
      assert.equal(captured!.memory_enabled, false);
      // C10：降级说人话，模板明说长期记忆暂不可用、不许建后备记忆。
      assert.ok(captured!.instruction_template.includes("长期记忆暂不可用"));
      assert.ok(captured!.degradation_labels.includes("memory_unavailable"));
    } finally {
      store.close();
    }
  });

  it("12. findReviewRunByReviewerSession：无记录 undefined，插入后可查", () => {
    const dir = scratch();
    const store = new Store(dir.data);
    try {
      assert.equal(store.findReviewRunByReviewerSession("sess-none"), undefined);
      const row: ReviewRunRow = {
        id: "review-1",
        mission_id: "mission-1",
        cycle_id: null,
        reviewer_agent_id: "agent-1",
        reviewer_session_id: "sess-review",
        harness_id: "capture",
        model: null,
        status: "running",
        isolation_json: "{}",
        report_artifact_id: null,
        report_summary: null,
        started_at: "2026-01-07T12:00:00.000Z",
        ended_at: null,
        created_at: "2026-01-07T12:00:00.000Z",
      };
      store.insertReviewRun(row);
      const found = store.findReviewRunByReviewerSession("sess-review");
      assert.equal(found?.id, "review-1");
      assert.equal(found?.reviewer_agent_id, "agent-1");
    } finally {
      store.close();
    }
  });
});
