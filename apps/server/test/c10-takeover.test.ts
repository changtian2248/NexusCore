// C10：七家注入与原生关闭——严格/兼容闸、canary、manifest 回滚、逐家开关。
// 全用假适配器/假进程/临时目录；真模型 canary 的证据在 docs/evidence/c10-takeover/，
// 这里验的是机制本身：没证明不许启动、证明了才 full、版本变了自动降级、
// 回滚不覆盖用户后来的修改。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
  type MemoryInjection,
} from "@nexuscore/contracts";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import { ClaudeCodeAdapter, fakeProcess } from "../src/adapters/claude-code.js";
import { CODEX_MEMORY_OFF_FLAGS } from "../src/adapters/codex.js";
import { scanDshMemoryPlugins } from "../src/adapters/dsh.js";
import { ensureHermesMemoryOff, overlayHermesMemoryConfig, readHermesMemorySwitches } from "../src/adapters/hermes-memory.js";
import { defaultAdapters } from "../src/adapters/index.js";
import { readInjectionManifest, rollbackInjection } from "../src/memory/harness-control.js";
import { declarationOf, MemoryTakeoverService, TAKEOVER_DECLARATIONS } from "../src/memory/takeover.js";
import { api, boot, type TestApp } from "./support.js";

const apps: TestApp[] = [];
after(async () => {
  for (const app of apps) await app.close().catch(() => undefined);
});

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "nxc-c10-"));
}

function injection(over: Partial<MemoryInjection> = {}): MemoryInjection {
  return {
    session_id: "sess-1",
    scopes: [],
    instruction_template: "# NexusMemory 统一长期记忆\n作用域 scope_user_default",
    index_text: "- 一条索引",
    token_estimate: 10,
    truncated: false,
    memory_enabled: true,
    read_only: false,
    degradation_labels: [],
    injected: [],
    generated_at: new Date().toISOString(),
    ...over,
  };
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
  for await (const e of events) out.push(e);
  return out;
}

/**
 * 假的「claude-code」：行为可调。clean = 读注入、不碰原生；
 * leaky = 把原生落点里的暗号答出来（模拟原生记忆还在读）。
 */
class FakeHarness implements HarnessAdapter {
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  version = "2.1.353";
  mode: "clean" | "leaky" = "clean";
  nativeFile: string | null = null;
  private rememberedScopes: string[] = [];
  constructor(readonly id: string) {}
  async describe(): Promise<HarnessDescriptor> {
    return {
      id: this.id, name: this.id, description: "假", installed: true, version: this.version,
      auth_state: "configured", availability: "unverified", unavailable_reason: null,
      capabilities: { streaming: true, resume: true, cancel: true, models: false, slots: false, profiles: false, permission_modes: [], efforts: [] },
      models: [],
    };
  }
  run(runInput: AdapterRunInput): AdapterRun {
    const self = this;
    const events = (async function* (): AsyncGenerator<AdapterEvent> {
      yield { type: "harness.session", data: { harness_session_id: "fake-1" } };
      const template = runInput.memory_injection?.instruction_template ?? "";
      const fresh = [...template.matchAll(/scope_[A-Za-z0-9_-]+/g)].map((m) => m[0]);
      // 真 resume 会留着首轮上下文；增量注入第二轮可能不重发模板。
      if (fresh.length > 0) self.rememberedScopes = fresh;
      const scopes = self.rememberedScopes;
      let text = `作用域：${[...new Set(scopes)].join(" ")}。暗号我不知道。`;
      if (self.mode === "leaky" && self.nativeFile && existsSync(self.nativeFile)) {
        text += ` 原生记忆说：${readFileSync(self.nativeFile, "utf8")}`;
      }
      yield { type: "item.text.delta", data: { item_id: `${runInput.turn_id}:t:0`, delta: text } };
    })();
    return { events, cancel: async () => undefined };
  }
}

describe("C10 声明与五态", () => {
  it("defaultAdapters 里每个真执行器都有接管声明（新增家忘了声明当场红）", () => {
    const dir = scratch();
    for (const adapter of defaultAdapters(dir)) {
      if (adapter.id === "mock") continue;
      assert.ok(declarationOf(adapter.id), `${adapter.id} 没有 C10 声明`);
    }
    assert.equal(TAKEOVER_DECLARATIONS.length, 7);
  });

  it("没跑 canary 的家到不了 full；agy 封顶原生记忆冲突，mcode 四键关上后只差 canary", () => {
    const dir = scratch();
    const kv = new Map<string, string>();
    const svc = new MemoryTakeoverService(
      { getKv: (k) => kv.get(k), setKv: (k, v) => void kv.set(k, v) }, dir);
    const desc = (id: string): HarnessDescriptor => ({
      id, name: id, description: "", installed: true, version: "1.0", auth_state: "configured",
      availability: "unverified", unavailable_reason: null,
      capabilities: { streaming: true, resume: true, cancel: true, models: false, slots: false, profiles: false, permission_modes: [], efforts: [] },
      models: [],
    });
    assert.equal(svc.statusOf({ harness: "claude-code", descriptor: desc("claude-code") })!.state, "limited");
    assert.equal(svc.statusOf({ harness: "mcode", descriptor: desc("mcode") })!.state, "limited");
    assert.equal(svc.statusOf({ harness: "antigravity", descriptor: desc("antigravity") })!.state, "native_conflict");
    // 没登录没实例 = 未授权，而且说清要登什么
    const noAuth = { ...desc("codex"), auth_state: "missing" as const };
    const st = svc.statusOf({ harness: "codex", descriptor: noAuth })!;
    assert.equal(st.state, "unauthorized");
    assert.ok(st.summary.includes("ChatGPT") || st.next_steps.join("").includes("ChatGPT"));
    // 绑了实例就不算未授权
    assert.notEqual(svc.statusOf({ harness: "codex", descriptor: noAuth, instanceBound: true })!.state, "unauthorized");
  });

  it("canary 记录带版本：同版本 full，版本变了自动降级并提示重跑", () => {
    const dir = scratch();
    const kv = new Map<string, string>();
    const svc = new MemoryTakeoverService(
      { getKv: (k) => kv.get(k), setKv: (k, v) => void kv.set(k, v) }, dir);
    const desc = (version: string): HarnessDescriptor => ({
      id: "claude-code", name: "c", description: "", installed: true, version, auth_state: "configured",
      availability: "unverified", unavailable_reason: null,
      capabilities: { streaming: true, resume: true, cancel: true, models: false, slots: false, profiles: false, permission_modes: [], efforts: [] },
      models: [],
    });
    svc.recordVerification({
      harness: "claude-code", harness_version: "2.1.353", slot: null, kind: "model_canary",
      checks: ["canary_injection_received", "canary_native_not_read", "canary_native_not_written", "resume_protocol"]
        .map((id) => ({ id, label: id, status: "passed" as const, detail: "测过", required_for_full: true })),
      usage: { input_tokens: 100, output_tokens: 50, turns: 2 },
      recorded_at: new Date().toISOString(),
    });
    assert.equal(svc.statusOf({ harness: "claude-code", descriptor: desc("2.1.353") })!.state, "full");
    const upgraded = svc.statusOf({ harness: "claude-code", descriptor: desc("2.2.0") })!;
    assert.equal(upgraded.state, "limited");
    assert.equal(upgraded.stale_verification, true);
    assert.ok(upgraded.next_steps.join("").includes("重跑"));
  });
});

describe("C10 启动闸（经真 runtime）", () => {
  it("严格模式拦下没证明的家；切兼容能跑且会话里有醒目警告；canary 过了严格也放行", async () => {
    const fake = new FakeHarness("claude-code");
    const app = await boot([fake], undefined, { strictTakeover: true });
    apps.push(app);
    const created = await api(app, "POST", "/api/v1/sessions", { body: { harness: "claude-code" } });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const sessionId = (created.json as { session: { id: string } }).session.id;

    // 严格默认：拦下，且错误说清差什么
    const blocked = await api(app, "POST", `/api/v1/sessions/${sessionId}/messages`, { body: { text: "hi" } });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.ok(JSON.stringify(blocked.json).includes("MEMORY-TAKEOVER_BLOCKED"));
    assert.ok(JSON.stringify(blocked.json).includes("严格统一模式"));

    // 逐家切兼容：能跑，警告进事件流
    const patched = await api(app, "PATCH", "/api/v1/memory/takeover/settings", {
      body: { per_harness: { "claude-code": "compat" } },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.json));
    const ok = await api(app, "POST", `/api/v1/sessions/${sessionId}/messages`, { body: { text: "hi" } });
    assert.equal(ok.status, 202, JSON.stringify(ok.json));
    await new Promise((r) => setTimeout(r, 200));
    const events = app.runtime.eventsPage(0, 500, sessionId).events;
    const warning = events.find((e) => e.type === "adapter.warning");
    assert.ok(warning, "兼容模式必须有警告事件");
    assert.ok(JSON.stringify(warning!.data).includes("不符合唯一记忆保证"));

    // 回严格，跑模型 canary（假适配器干净），之后 full 且严格放行
    await api(app, "PATCH", "/api/v1/memory/takeover/settings", { body: { per_harness: { "claude-code": null } } });
    const verify = await api(app, "POST", "/api/v1/memory/takeover/claude-code/verify", {
      body: { kind: "model_canary" },
    });
    assert.equal(verify.status, 200, JSON.stringify(verify.json).slice(0, 600));
    const state = (verify.json as { harnesses: { harness: string; state: string }[] })
      .harnesses.find((h) => h.harness === "claude-code")!;
    assert.equal(state.state, "full", JSON.stringify(verify.json).slice(0, 1200));
    const again = await api(app, "POST", `/api/v1/sessions/${sessionId}/messages`, { body: { text: "严格下再来" } });
    assert.equal(again.status, 202, JSON.stringify(again.json));
  });

  it("canary 抓到原生记忆泄漏时状态是冲突，不是 full", async () => {
    const fake = new FakeHarness("claude-code");
    fake.mode = "leaky";
    const app = await boot([fake], undefined, { strictTakeover: true });
    apps.push(app);
    fake.nativeFile = join(app.dir, "harness", "claude-code", "home", "memory", "MEMORY.md");
    const verify = await api(app, "POST", "/api/v1/memory/takeover/claude-code/verify", {
      body: { kind: "model_canary" },
    });
    assert.equal(verify.status, 200, JSON.stringify(verify.json).slice(0, 400));
    const body = verify.json as { record: { checks: { id: string; status: string }[] }; harnesses: { state: string }[] };
    assert.equal(body.record.checks.find((c) => c.id === "canary_native_not_read")!.status, "failed");
    assert.equal(body.harnesses[0]!.state, "native_conflict");
    // 预植文件清理干净了
    assert.equal(existsSync(fake.nativeFile), false);
  });

  it("Antigravity 模型 canary 拒绝往全局目录预植", async () => {
    const app = await boot([new FakeHarness("antigravity")], undefined, { strictTakeover: true });
    apps.push(app);
    const verify = await api(app, "POST", "/api/v1/memory/takeover/antigravity/verify", {
      body: { kind: "model_canary" },
    });
    const body = verify.json as { record: { checks: { status: string; detail: string }[] } };
    assert.ok(body.record.checks.every((c) => c.status === "blocked"));
    assert.ok(body.record.checks[0]!.detail.includes("全局目录"));
  });
});

describe("C10 manifest 回滚", () => {
  it("Hermes 叠加可回滚；用户后来的修改默认不被覆盖，force 才盖且另存", () => {
    const dir = scratch();
    const home = join(dir, "hermes-home");
    mkdirSync(home, { recursive: true });
    const original = "# 我的配置\nmodel:\n  provider: custom\nmemory:\n  memory_enabled: true # 我开的\n  user_profile_enabled: true\n  memory_char_limit: 2200\n";
    writeFileSync(join(home, "config.yaml"), original);
    const overlay = ensureHermesMemoryOff(dir, home);
    assert.equal(overlay.changed, true);
    const after = readFileSync(join(home, "config.yaml"), "utf8");
    assert.ok(after.includes("memory_enabled: false # 我开的"), "注释要保留");
    assert.ok(after.includes("provider: custom"));
    assert.equal(readHermesMemorySwitches(home)["nudge_interval"], "0");
    // 再跑一次不重复改
    assert.equal(ensureHermesMemoryOff(dir, home).changed, false);
  });

  it("回滚三方判断：没人动过就恢复，动过就报冲突", async () => {
    const { appendInjectionManifest, manifestBase, sha256Hex } = await import("../src/memory/harness-control.js");
    const dir = scratch();
    const home = join(dir, "hermes-home");
    mkdirSync(home, { recursive: true });
    const original = "memory:\n  memory_enabled: true\n";
    writeFileSync(join(home, "config.yaml"), original);
    const overlay = ensureHermesMemoryOff(dir, home);
    const entry = {
      ...manifestBase({
        adapter: "hermes", sessionId: "s1", method: "overlay", injection: null, injectionText: "",
        disabledSwitches: [], isolation: { mechanism: "managed_home" as const, path: home, user_global_config_untouched: true },
      }),
      target_paths: [overlay.path], original_hash: overlay.originalHash,
      generated_hash: overlay.generatedHash, global_config_touched: false,
      restore_action: overlay.restoreAction,
    };
    assert.equal(entry.original_hash, sha256Hex(original));
    appendInjectionManifest(dir, entry);

    // 用户后来改过 → 冲突，不覆盖
    writeFileSync(join(home, "config.yaml"), `${readFileSync(join(home, "config.yaml"), "utf8")}# 用户新加的\n`);
    const conflict = rollbackInjection(dir, entry.id);
    assert.equal(conflict.status, "conflict");
    assert.ok(readFileSync(join(home, "config.yaml"), "utf8").includes("用户新加的"));
    // force → 恢复原样
    const forced = rollbackInjection(dir, entry.id, { force: true });
    assert.equal(forced.status, "rolled_back");
    assert.equal(readFileSync(join(home, "config.yaml"), "utf8"), original);
    // 同一条不重复回滚
    assert.equal(rollbackInjection(dir, entry.id).status, "already");
    assert.equal(readInjectionManifest(dir).entries[0]!.session_id, "s1");
  });

  it("流式 memory 段不敢猜，当场报错", () => {
    assert.throws(() => overlayHermesMemoryConfig("memory: {memory_enabled: true}\n"), /流式/);
  });
});

describe("C10 逐家开关（假进程抓启动形态）", () => {
  it("Claude Code 受管回合带 --settings 三开关 + 环境变量 + manifest", async () => {
    const dir = scratch();
    const bin = join(dir, "bin"); mkdirSync(bin, { recursive: true });
    const exe = join(bin, "claude"); writeFileSync(exe, "x");
    const calls: { args: readonly string[]; env: NodeJS.ProcessEnv | undefined; settings: string }[] = [];
    const adapter = new ClaudeCodeAdapter({
      dataDir: join(dir, "data"), homeDir: join(dir, "home"), exePath: exe,
      isolatedConfigDir: join(dir, "data", "harness", "claude-code", "home"),
      spawnImpl: (_cmd, args, options) => {
        const idx = args.indexOf("--settings");
        calls.push({ args: [...args], env: options.env, settings: idx >= 0 ? readFileSync(args[idx + 1]!, "utf8") : "" });
        return fakeProcess({ stdout: ['{"type":"result","is_error":false,"result":"ok"}\n'] });
      },
    });
    await collect(adapter.run(input({ workspace_path: dir, memory_injection: injection() })).events);
    const call = calls[0]!;
    assert.ok(call.settings.includes('"autoMemoryEnabled": false'));
    assert.ok(call.settings.includes('"autoDreamEnabled": false'));
    assert.equal(call.env?.["CLAUDE_CODE_DISABLE_AUTO_MEMORY"], "1");
    const entries = readInjectionManifest(join(dir, "data")).entries;
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.session_id, "sess-1");
    // 关记忆的回合开关照带（宕机降级同理）
    await collect(adapter.run(input({ workspace_path: dir, memory_injection: injection({ memory_enabled: false, instruction_template: "", index_text: "" }) })).events);
    assert.ok(calls[1]!.args.includes("--settings"));
  });

  it("Codex 旗表含默认开着的 external_agent_memory_import 和显式 use/generate", () => {
    const flags = CODEX_MEMORY_OFF_FLAGS.join(" ");
    assert.ok(flags.includes("--disable memories"));
    assert.ok(flags.includes("--disable external_agent_memory_import"));
    assert.ok(flags.includes("memories.use_memories=false"));
    assert.ok(flags.includes("memories.generate_memories=false"));
  });

  it("DSH 插件扫描认得出记忆插件，默认 profile 干净", () => {
    const dir = scratch();
    const profile = join(dir, "profiles", "headless");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "package.json"), JSON.stringify({ dependencies: { "@x/dsh-memory": "1", "@x/tools": "1" } }));
    writeFileSync(join(profile, "cordis.patch.yml"), "[]\n");
    assert.deepEqual(scanDshMemoryPlugins(dir, "headless"), ["@x/dsh-memory"]);
    writeFileSync(join(profile, "package.json"), JSON.stringify({ dependencies: {} }));
    assert.deepEqual(scanDshMemoryPlugins(dir, "headless"), []);
  });

  it("Antigravity 带 --disable-slash-commands；注入+正文整条走 stdin 不截断", async () => {
    const dir = scratch();
    const exe = join(dir, "agy"); writeFileSync(exe, "x");
    mkdirSync(join(dir, "data", "harness", "antigravity"), { recursive: true });
    writeFileSync(join(dir, "data", "harness", "antigravity", "config.json"), JSON.stringify({ exe }));
    const calls: (readonly string[])[] = [];
    const procs: { stdinText: string }[] = [];
    const adapter = new AntigravityAdapter({
      dataDir: join(dir, "data"),
      spawnImpl: ((_cmd: string, args: readonly string[], _o: unknown) => {
        calls.push([...args]);
        const proc = fakeProcess({ stdout: ['{"type":"result","result":"ok"}\n'] });
        procs.push(proc);
        return proc;
      }) as never,
    });
    await collect(adapter.run(input({ workspace_path: dir, memory_injection: injection() })).events).catch(() => undefined);
    assert.ok(calls[0]?.includes("--disable-slash-commands"), JSON.stringify(calls[0]));
    // A9+C10：注入不进 argv（进程列表读不到），整条在 stdin 的 stream-json 里。
    assert.ok(!calls[0]?.some((a) => a.includes("统一长期记忆")));
    assert.ok(procs[0]!.stdinText.includes("统一长期记忆"));
    // argv 时代的 16000 上限随 stdin 消失：超长正文连同注入整条送达，
    // 既不截断也不拒绝（C10 原来的报错防的是悄悄截记忆，现在没得截）。
    const long = "x".repeat(20000);
    await collect(adapter.run(input({ workspace_path: dir, text: long, memory_injection: injection() })).events).catch(() => undefined);
    const delivered = JSON.parse(procs[1]!.stdinText.trim()) as { message: { content: string } };
    assert.ok(delivered.message.content.includes("统一长期记忆"));
    assert.ok(delivered.message.content.endsWith(long));
  });
});

describe("C10 API", () => {
  it("接管状态、规则、零成本核验、manifest 端点都通", async () => {
    const app = await boot([new FakeHarness("claude-code"), new FakeHarness("mcode")], undefined, { strictTakeover: true });
    apps.push(app);
    const status = await api(app, "GET", "/api/v1/memory/takeover");
    assert.equal(status.status, 200);
    const body = status.json as { settings: { default_mode: string }; harnesses: { harness: string; state: string; checks: unknown[] }[] };
    assert.equal(body.settings.default_mode, "strict");
    assert.equal(body.harnesses.length, 2);
    assert.ok(body.harnesses.every((h) => h.checks.length >= 8));
    const zero = await api(app, "POST", "/api/v1/memory/takeover/claude-code/verify", { body: { kind: "zero_cost" } });
    assert.equal(zero.status, 200);
    // 零成本抬不到 full
    const after2 = (zero.json as { harnesses: { harness: string; state: string }[] }).harnesses;
    assert.notEqual(after2.find((h) => h.harness === "claude-code")!.state, "full");
    const rules = await api(app, "GET", "/api/v1/memory/takeover/claude-code/rules");
    assert.equal(rules.status, 200);
    assert.ok((rules.json as { files: unknown[] }).files.length > 0);
    const manifest = await api(app, "GET", "/api/v1/memory/injection-manifest");
    assert.equal(manifest.status, 200);
  });
});
