import { describe, expect, it } from "vitest";
import {
  BRIDGE_ERROR_CODES,
  HostBridge,
  formatErrorEnvelope,
  isManagerHotkey,
  resolveIframeSrc,
  validateExternalUrl,
  validateRpcPath,
  type HostBridgeDeps,
  type HostBridgeOptions,
  type HostBridgeStatus,
} from "./bridge.js";

interface FakeTimer {
  readonly id: number;
  readonly fn: () => void;
  readonly at: number;
  cleared: boolean;
}

interface FakeTimers {
  readonly setTimeout: (fn: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
  advance(ms: number): void;
  pending(): number;
}

function createFakeTimers(): FakeTimers {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, FakeTimer>();
  return {
    setTimeout(fn, ms) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { id, fn, at: now + ms, cleared: false });
      return id;
    },
    clearTimeout(handle) {
      const timer = typeof handle === "number" ? timers.get(handle) : undefined;
      if (timer !== undefined) {
        timer.cleared = true;
        timers.delete(timer.id);
      }
    },
    advance(ms) {
      now += ms;
      for (;;) {
        const due = Array.from(timers.values())
          .filter((timer) => !timer.cleared && timer.at <= now)
          .sort((a, b) => a.at - b.at);
        const first = due[0];
        if (first === undefined) break;
        timers.delete(first.id);
        first.fn();
      }
    },
    pending() {
      return timers.size;
    },
  };
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

interface ApiCall {
  method: string;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
}

interface StorageCall {
  op: string;
  key?: string;
  value?: unknown;
}

const PACK_WINDOW = { name: "fake-pack-window" };

interface HarnessOptions {
  onSound?: (key: string) => void;
  isBuiltin?: boolean;
  packBuiltin?: boolean;
  timeoutMs?: number;
  manifest?: { boot?: { timeout_ms?: number }; start_path?: string | null } | null;
  requestApi?: HostBridgeDeps["requestApi"];
  generation?: number | null;
  entryUrl?: string | null;
  capabilities?: string[];
  hostTheme?: "light" | "dark";
  hostThemeTokens?: Record<string, string> | null;
  hostLocale?: string;
}

interface Harness {
  readonly bridge: HostBridge;
  readonly posted: Array<Record<string, unknown>>;
  readonly statuses: HostBridgeStatus[];
  readonly readyInfos: Array<{ title?: string }>;
  readonly apiCalls: ApiCall[];
  readonly storageCalls: StorageCall[];
  readonly storageMap: Map<string, unknown>;
  readonly titles: string[];
  readonly notifications: Array<{ title: string; body: string | undefined }>;
  readonly externals: string[];
  readonly logs: Array<{ level: string; message: string }>;
  readonly counters: { openManager: number; reload: number; unsubscribed: number; timeout: number };
  readonly timers: FakeTimers;
  readonly clearCalls: unknown[];
  readonly listeners: Array<(data: unknown, source: unknown) => void>;
  emit(data: unknown, source?: unknown): void;
  setRequestApi(handler: HostBridgeDeps["requestApi"]): void;
  failStorage(error: Error): void;
  failOpenManager(error: Error): void;
  setPackWindow(value: unknown): void;
  postsOfType(type: string): Array<Record<string, unknown>>;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const posted: Array<Record<string, unknown>> = [];
  const statuses: HostBridgeStatus[] = [];
  const readyInfos: Array<{ title?: string }> = [];
  const apiCalls: ApiCall[] = [];
  const storageCalls: StorageCall[] = [];
  const storageMap = new Map<string, unknown>();
  const titles: string[] = [];
  const notifications: Array<{ title: string; body: string | undefined }> = [];
  const externals: string[] = [];
  const logs: Array<{ level: string; message: string }> = [];
  const counters = { openManager: 0, reload: 0, unsubscribed: 0, timeout: 0 };
  const listeners: Array<(data: unknown, source: unknown) => void> = [];
  const timers = createFakeTimers();
  const clearCalls: unknown[] = [];
  let packWindow: unknown = PACK_WINDOW;
  let storageFailure: Error | null = null;
  let openManagerFailure: Error | null = null;
  let requestHandler: HostBridgeDeps["requestApi"] =
    options.requestApi ?? (async () => ({ status: 200, body: { ok: true } }));

  const deps: HostBridgeDeps = {
    playSound: (key) => options.onSound?.(key),
    postToPack: (message) => {
      posted.push(message as Record<string, unknown>);
    },
    subscribe: (listener) => {
      listeners.push(listener);
      return () => {
        counters.unsubscribed += 1;
        const index = listeners.indexOf(listener);
        if (index !== -1) listeners.splice(index, 1);
      };
    },
    packWindow: () => packWindow,
    requestApi: (req) => {
      const call: ApiCall = { method: req.method, path: req.path };
      if (req.body !== undefined) call.body = req.body;
      if (req.headers !== undefined) call.headers = req.headers;
      apiCalls.push(call);
      return requestHandler(req);
    },
    storage: {
      get: (key) => {
        storageCalls.push({ op: "get", key });
        if (storageFailure !== null) throw storageFailure;
        return storageMap.get(key);
      },
      set: (key, value) => {
        storageCalls.push({ op: "set", key, value });
        if (storageFailure !== null) throw storageFailure;
        storageMap.set(key, value);
      },
      remove: (key) => {
        storageCalls.push({ op: "remove", key });
        if (storageFailure !== null) throw storageFailure;
        storageMap.delete(key);
      },
      clear: () => {
        storageCalls.push({ op: "clear" });
        if (storageFailure !== null) throw storageFailure;
        storageMap.clear();
      },
    },
    openManager: () => {
      counters.openManager += 1;
      if (openManagerFailure !== null) throw openManagerFailure;
    },
    reloadActive: () => {
      counters.reload += 1;
    },
    setTitle: (title) => {
      titles.push(title);
    },
    notify: (title, body) => {
      notifications.push({ title, body });
    },
    openExternal: (url) => {
      externals.push(url);
    },
    log: (level, message) => {
      logs.push({ level, message });
    },
    setTimeout: (fn, ms) => timers.setTimeout(fn, ms),
    clearTimeout: (handle) => {
      clearCalls.push(handle);
      timers.clearTimeout(handle);
    },
  };

  const pack: HostBridgeOptions["pack"] = {
    id: "com.example.demo",
    name: "Demo Pack",
    version: "1.2.3",
    capabilities: options.capabilities ?? [
      "read-sessions",
      "events",
      "storage",
      "notifications",
      "external-links",
    ],
    entry_url: "/api/v1/ui-packs/com.example.demo/files/index.html?gen=3",
    generation: 3,
    manifest: { boot: { timeout_ms: options.timeoutMs ?? 5000 }, start_path: "#/home" },
  };
  if (options.generation === null) delete pack.generation;
  else if (options.generation !== undefined) pack.generation = options.generation;
  if (options.entryUrl === null) delete pack.entry_url;
  else if (options.entryUrl !== undefined) pack.entry_url = options.entryUrl;
  if (options.manifest !== undefined) pack.manifest = options.manifest;
  if (options.packBuiltin === true) pack.builtin = true;

  const host: HostBridgeOptions["host"] = {
    version: "0.1.0",
    locale: options.hostLocale ?? "zh-CN",
    theme: options.hostTheme ?? "dark",
    themeTokens:
      options.hostThemeTokens === undefined
        ? { "--nx-accent": "#6b9bff" }
        : options.hostThemeTokens,
  };

  const bridgeOptions: HostBridgeOptions = {
    pack,
    host,
    deps,
    onStatus: (status) => {
      statuses.push(status);
    },
    onReady: (info) => {
      readyInfos.push(info);
    },
    onTimeout: () => {
      counters.timeout += 1;
    },
  };
  if (options.isBuiltin !== undefined) bridgeOptions.isBuiltin = options.isBuiltin;
  const bridge = new HostBridge(bridgeOptions);

  return {
    bridge,
    posted,
    statuses,
    readyInfos,
    apiCalls,
    storageCalls,
    storageMap,
    titles,
    notifications,
    externals,
    logs,
    counters,
    timers,
    clearCalls,
    listeners,
    emit(data, source = PACK_WINDOW) {
      for (const listener of [...listeners]) listener(data, source);
    },
    setRequestApi(handler) {
      requestHandler = handler;
    },
    failStorage(error) {
      storageFailure = error;
    },
    failOpenManager(error) {
      openManagerFailure = error;
    },
    setPackWindow(value) {
      packWindow = value;
    },
    postsOfType(type) {
      return posted.filter((message) => message["type"] === type);
    },
  };
}

function packMessage(type: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { source: "nexus-pack", type, ...extra };
}

function hello(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return packMessage("nexus:hello", { protocol: 1, ...extra });
}

function rpc(
  id: string,
  method: string,
  path: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return packMessage("nexus:rpc", { id, method, path, ...extra });
}

function lastPost(harness: Harness, type: string): Record<string, unknown> {
  const posts = harness.postsOfType(type);
  const last = posts[posts.length - 1];
  if (last === undefined) throw new Error(`未找到类型为 ${type} 的 post 消息`);
  return last;
}

function readyHarness(options: HarnessOptions = {}): Harness {
  const harness = createHarness(options);
  harness.bridge.start();
  harness.emit(hello());
  harness.posted.length = 0;
  return harness;
}

describe("HostBridge：握手与启动", () => {
  it("start() 后收到 nexus:hello → 回 nexus:init，context 字段完整且状态 ready", () => {
    const h = createHarness();
    expect(h.bridge.getStatus()).toBe("idle");
    h.bridge.start();
    expect(h.bridge.getStatus()).toBe("loading");
    expect(h.statuses).toEqual(["loading"]);

    h.emit(hello());
    expect(h.bridge.getStatus()).toBe("ready");
    expect(h.posted).toEqual([
      {
        source: "nexus-host",
        type: "nexus:init",
        protocol: 1,
        context: {
          protocol: 1,
          pack: {
            id: "com.example.demo",
            name: "Demo Pack",
            version: "1.2.3",
            capabilities: ["read-sessions", "events", "storage", "notifications", "external-links"],
          },
          host: {
            version: "0.1.0",
            locale: "zh-CN",
            theme: "dark",
            themeTokens: { "--nx-accent": "#6b9bff" },
            reduceMotion: false, motionIntensity: 2, soundEnabled: true,
          },
          generation: 3,
          entryUrl: "/api/v1/ui-packs/com.example.demo/files/index.html?gen=3",
          startPath: "#/home",
        },
      },
    ]);
    expect(h.statuses).toEqual(["loading", "ready"]);
  });

  it("每次 hello 都回 init（允许 SDK 重试）；缺省 entry_url/generation/manifest 时 context 使用默认值", () => {
    const h = createHarness({ generation: null, entryUrl: null, manifest: null });
    h.bridge.start();
    h.emit(hello());
    h.emit(hello());
    const inits = h.postsOfType("nexus:init");
    expect(inits).toHaveLength(2);
    const context = inits[0]?.["context"] as {
      generation: number;
      entryUrl: string;
      startPath: string | null;
    };
    expect(context.generation).toBe(1);
    expect(context.entryUrl).toBe("");
    expect(context.startPath).toBeNull();
    expect(inits[1]?.["protocol"]).toBe(1);
  });

  it("忽略非宿主来源 / 错误 source / 非对象 / 未知 type / 非法 protocol，且绝不抛出", () => {
    const h = createHarness();
    h.bridge.start();
    expect(() => {
      h.emit(hello(), { other: true });
      h.emit(null);
      h.emit("string");
      h.emit([1, 2]);
      h.emit({ source: "nexus-host", type: "nexus:hello", protocol: 1 });
      h.emit({ source: "nexus-pack", type: 42 });
      h.emit(packMessage("nexus:unknown", { foo: 1 }));
      h.emit(packMessage("nexus:hello", { protocol: 2 }));
      h.emit(packMessage("nexus:hello", { protocol: "1" }));
      h.emit(packMessage("nexus:hello"));
    }).not.toThrow();
    expect(h.posted).toHaveLength(0);
    expect(h.bridge.getStatus()).toBe("loading");
    expect(h.logs.some((entry) => entry.level === "warn")).toBe(true);

    // packWindow() 为 null 时，source 也为 null 也不处理
    h.setPackWindow(null);
    h.emit(hello(), null);
    expect(h.posted).toHaveLength(0);
    expect(h.bridge.getStatus()).toBe("loading");
  });
});

describe("HostBridge：看门狗与 ready", () => {
  it("start() 启动看门狗：超时未 hello → onTimeout + status timeout", () => {
    const h = createHarness({ timeoutMs: 5000 });
    h.bridge.start();
    expect(h.timers.pending()).toBe(1);
    h.timers.advance(4999);
    expect(h.counters.timeout).toBe(0);
    expect(h.bridge.getStatus()).toBe("loading");
    h.timers.advance(1);
    expect(h.counters.timeout).toBe(1);
    expect(h.bridge.getStatus()).toBe("timeout");
    expect(h.statuses).toEqual(["loading", "timeout"]);
  });

  it("hello 后清看门狗，再推进不再触发 timeout（clear 被调用）", () => {
    const h = createHarness({ timeoutMs: 5000 });
    h.bridge.start();
    h.emit(hello());
    expect(h.clearCalls).toHaveLength(1);
    h.timers.advance(120_000);
    expect(h.counters.timeout).toBe(0);
    expect(h.bridge.getStatus()).toBe("ready");
    expect(h.statuses).toEqual(["loading", "ready"]);
  });

  it("boot.timeout_ms 夹取在 1000..120000，缺省 15000", () => {
    const low = createHarness({ timeoutMs: 10 });
    low.bridge.start();
    low.timers.advance(999);
    expect(low.counters.timeout).toBe(0);
    low.timers.advance(1);
    expect(low.counters.timeout).toBe(1);

    const high = createHarness({ timeoutMs: 999_999 });
    high.bridge.start();
    high.timers.advance(119_999);
    expect(high.counters.timeout).toBe(0);
    high.timers.advance(1);
    expect(high.counters.timeout).toBe(1);

    const fallback = createHarness({ manifest: { boot: {}, start_path: null } });
    fallback.bridge.start();
    fallback.timers.advance(14_999);
    expect(fallback.counters.timeout).toBe(0);
    fallback.timers.advance(1);
    expect(fallback.counters.timeout).toBe(1);
  });

  it("builtin：start() 立即 ready，不启动看门狗，不触发 timeout", () => {
    const h = createHarness({ isBuiltin: true });
    h.bridge.start();
    expect(h.bridge.getStatus()).toBe("ready");
    expect(h.statuses).toEqual(["ready"]);
    expect(h.timers.pending()).toBe(0);
    h.timers.advance(1_000_000);
    expect(h.counters.timeout).toBe(0);
    expect(h.bridge.getStatus()).toBe("ready");

    // pack.builtin 同样生效
    const h2 = createHarness({ packBuiltin: true });
    h2.bridge.start();
    expect(h2.bridge.getStatus()).toBe("ready");
    expect(h2.timers.pending()).toBe(0);
  });

  it("nexus:ready：onReady 收到截断 title、deps.setTitle、status ready 并清看门狗", () => {
    const h = createHarness({ timeoutMs: 5000 });
    h.bridge.start();
    h.emit(hello());
    const longTitle = "题".repeat(250);
    h.emit(packMessage("nexus:ready", { app: { title: longTitle } }));
    expect(h.readyInfos).toHaveLength(1);
    expect(h.readyInfos[0]?.title).toBe(longTitle.slice(0, 200));
    expect(h.titles).toEqual([longTitle.slice(0, 200)]);
    expect(h.bridge.getStatus()).toBe("ready");
    expect(h.clearCalls).toHaveLength(1);

    // 未 hello 直接 ready 也清看门狗、置 ready；无 title 时不调用 setTitle
    const h2 = createHarness({ timeoutMs: 5000 });
    h2.bridge.start();
    h2.emit(packMessage("nexus:ready"));
    expect(h2.bridge.getStatus()).toBe("ready");
    expect(h2.readyInfos).toEqual([{}]);
    expect(h2.titles).toEqual([]);
    h2.timers.advance(5000);
    expect(h2.counters.timeout).toBe(0);

    // 空标题不调用 setTitle，但 onReady 仍收到 title:""
    const h3 = readyHarness();
    h3.emit(packMessage("nexus:ready", { app: { title: "" } }));
    expect(h3.readyInfos).toEqual([{ title: "" }]);
    expect(h3.titles).toEqual([]);
  });
});

describe("HostBridge：RPC 代理", () => {
  it("合法只读 GET：调用 requestApi（method/path/body/headers），回 ok:true 带 status/body", async () => {
    const h = readyHarness({
      requestApi: async () => ({ status: 200, body: { sessions: [] } }),
    });
    h.emit(rpc("r1", "GET", "/api/v1/sessions"));
    expect(h.apiCalls).toEqual([{ method: "GET", path: "/api/v1/sessions" }]);
    expect(h.timers.pending()).toBe(1);
    await flushAsync();
    expect(h.timers.pending()).toBe(0);
    expect(lastPost(h, "nexus:rpc:result")).toEqual({
      source: "nexus-host",
      type: "nexus:rpc:result",
      id: "r1",
      ok: true,
      status: 200,
      body: { sessions: [] },
    });

    // HTTP 4xx/5xx 仍 ok:true，由调用方按 status 判断
    h.setRequestApi(async () => ({ status: 404, body: { error: { code: "X" } } }));
    h.emit(
      rpc("r2", "GET", "/api/v1/sessions/s-1", {
        headers: { "x-trace": "abc" },
      }),
    );
    expect(h.apiCalls[1]).toEqual({
      method: "GET",
      path: "/api/v1/sessions/s-1",
      headers: { "x-trace": "abc" },
    });
    await flushAsync();
    const results = h.postsOfType("nexus:rpc:result");
    expect(results[1]).toEqual({
      source: "nexus-host",
      type: "nexus:rpc:result",
      id: "r2",
      ok: true,
      status: 404,
      body: { error: { code: "X" } },
    });
    expect(h.timers.pending()).toBe(0);
  });

  it("C4 恶意包：只声明 read-sessions，却建会话/导备份/读记忆/调未声明端点，桥全拒且不碰 requestApi", () => {
    const h = readyHarness({ capabilities: ["read-sessions"] });
    const attacks: Array<[string, string, string]> = [
      ["a1", "POST", "/api/v1/sessions"],
      ["a2", "POST", "/api/v1/sessions/s-1/messages"],
      ["a3", "GET", "/api/v1/backups"],
      ["a4", "POST", "/api/v1/backups"],
      ["a5", "GET", "/api/v1/memory/scopes"],
      ["a6", "GET", "/api/v1/teams"],
      ["a7", "GET", "/api/v1/approvals"],
      ["a8", "GET", "/api/v1/providers"],
      ["a9", "GET", "/api/v1/sessions/s-1/privacy"],
      ["a10", "GET", "/api/v1/security/audit"],
      ["a11", "POST", "/api/v1/security/emergency-stop/release"],
      ["a12", "GET", "/api/v1/sessions%2f..%2fbackups"],
    ];
    for (const [id, method, path] of attacks) h.emit(rpc(id, method, path));
    expect(h.apiCalls).toEqual([]);
    const results = h.postsOfType("nexus:rpc:result");
    expect(results).toHaveLength(attacks.length);
    for (const result of results) expect(result["ok"]).toBe(false);
    // 未声明的宿主能力同样拒：事件订阅、存储、通知、外链
    h.emit(packMessage("nexus:subscribe", { channels: ["session"] }));
    h.emit(packMessage("nexus:storage", { id: "s1", op: "get", key: "k" }));
    expect(h.storageCalls).toEqual([]);
    expect(h.counters.unsubscribed).toBe(0);
  });

  it("C4 纯主题包零能力：任何 RPC 都拒，但 ready/主题照常", async () => {
    const h = readyHarness({ capabilities: [] });
    h.emit(rpc("z1", "GET", "/api/v1/sessions"));
    h.emit(rpc("z2", "GET", "/api/v1/health"));
    expect(h.apiCalls).toEqual([]);
    expect(h.postsOfType("nexus:rpc:result").every((r) => r["ok"] === false)).toBe(true);
  });

  it("RPC 拒绝：非法 path / method / body / headers / id 均不回 requestApi，回 BRIDGE_REJECTED", () => {
    const h = readyHarness();
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    const cases: Array<{ readonly name: string; readonly message: Record<string, unknown> }> = [
      { name: "管理端点 /api/v1/ui-packs", message: rpc("bad-1", "GET", "/api/v1/ui-packs") },
      { name: "管理端点子路径", message: rpc("bad-2", "POST", "/api/v1/ui-packs/x/activate") },
      { name: "前缀匹配 ui-packs", message: rpc("bad-3", "GET", "/api/v1/ui-packs2") },
      { name: "包含 ..", message: rpc("bad-4", "GET", "/api/v1/../x") },
      { name: "包含 %2e%2e", message: rpc("bad-5", "GET", "/api/v1/%2e%2e/x") },
      { name: "包含大写 %2E", message: rpc("bad-6", "GET", "/api/v1/%2E%2E/x") },
      { name: "绝对 URL", message: rpc("bad-7", "GET", "http://evil") },
      { name: "非 /api/v1 前缀", message: rpc("bad-8", "GET", "/other") },
      { name: "反斜杠", message: rpc("bad-9", "GET", "/api/v1/a\\b") },
      { name: "hash", message: rpc("bad-10", "GET", "/api/v1/a#b") },
      { name: "控制字符", message: rpc("bad-11", "GET", "/api/v1/a\u0000b") },
      { name: "method TRACE", message: rpc("bad-12", "TRACE", "/api/v1/sessions") },
      { name: "method 小写", message: rpc("bad-13", "get", "/api/v1/sessions") },
      { name: "path 非字符串", message: rpc("bad-14", "GET", 42 as unknown as string) },
      {
        name: "body 超 2MiB",
        message: rpc("bad-15", "POST", "/api/v1/sessions", {
          body: "x".repeat(2 * 1024 * 1024 + 1),
        }),
      },
      {
        name: "body 不可序列化(BigInt)",
        message: rpc("bad-16", "POST", "/api/v1/sessions", { body: 10n }),
      },
      {
        name: "body 不可序列化(循环)",
        message: rpc("bad-17", "POST", "/api/v1/sessions", { body: circular }),
      },
      {
        name: "headers.authorization",
        message: rpc("bad-18", "GET", "/api/v1/sessions", {
          headers: { authorization: "Bearer x" },
        }),
      },
      {
        name: "headers.Authorization",
        message: rpc("bad-19", "GET", "/api/v1/sessions", {
          headers: { Authorization: "Bearer x" },
        }),
      },
      {
        name: "headers.cookie",
        message: rpc("bad-20", "GET", "/api/v1/sessions", { headers: { Cookie: "a=b" } }),
      },
      {
        name: "header 值超长",
        message: rpc("bad-21", "GET", "/api/v1/sessions", {
          headers: { "x-big": "v".repeat(2001) },
        }),
      },
      {
        name: "header 非字符串",
        message: rpc("bad-22", "GET", "/api/v1/sessions", { headers: { "x-num": 5 } }),
      },
      {
        name: "headers 非对象",
        message: rpc("bad-23", "GET", "/api/v1/sessions", { headers: ["a"] }),
      },
      { name: "id 为空", message: rpc("", "GET", "/api/v1/sessions") },
      { name: "id 过长", message: rpc("i".repeat(121), "GET", "/api/v1/sessions") },
      {
        name: "id 缺失",
        message: { source: "nexus-pack", type: "nexus:rpc", method: "GET", path: "/api/v1/sessions" },
      },
      {
        name: "id 非字符串",
        message: { source: "nexus-pack", type: "nexus:rpc", id: 123, method: "GET", path: "/api/v1/sessions" },
      },
    ];
    for (const item of cases) h.emit(item.message);
    expect(h.apiCalls).toHaveLength(0);
    const results = h.postsOfType("nexus:rpc:result");
    expect(results).toHaveLength(cases.length);
    for (const [index, item] of cases.entries()) {
      const result = results[index];
      expect(result?.["ok"], item.name).toBe(false);
      const error = result?.["error"] as { code?: string; message?: string } | undefined;
      expect(error?.code, item.name).toBe(BRIDGE_ERROR_CODES.rejected);
      expect(typeof error?.message, item.name).toBe("string");
    }
    expect(h.timers.pending()).toBe(0);
  });

  it("RPC 网络错误：requestApi reject / 同步抛错 → ok:false NXC-UI_PACK-NETWORK", async () => {
    const h = readyHarness({
      requestApi: async () => {
        throw new Error("网络炸了");
      },
    });
    h.emit(rpc("n1", "GET", "/api/v1/sessions"));
    await flushAsync();
    expect(lastPost(h, "nexus:rpc:result")).toMatchObject({
      id: "n1",
      ok: false,
      error: { code: BRIDGE_ERROR_CODES.network, message: "网络炸了" },
    });

    h.setRequestApi(() => {
      throw new Error("同步炸了");
    });
    h.emit(rpc("n2", "GET", "/api/v1/sessions"));
    expect(lastPost(h, "nexus:rpc:result")).toMatchObject({
      id: "n2",
      ok: false,
      error: { code: BRIDGE_ERROR_CODES.network, message: "同步炸了" },
    });
    expect(h.timers.pending()).toBe(0);
  });

  it("RPC 60 秒超时 → NXC-UI_PACK-TIMEOUT；迟到响应不再回包", async () => {
    const deferred: { resolve: ((value: { status: number; body: unknown }) => void) | null } = {
      resolve: null,
    };
    const h = readyHarness({
      requestApi: () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        }),
    });
    h.emit(rpc("t1", "GET", "/api/v1/sessions"));
    expect(h.timers.pending()).toBe(1);
    h.timers.advance(59_999);
    expect(h.postsOfType("nexus:rpc:result")).toHaveLength(0);
    h.timers.advance(1);
    expect(lastPost(h, "nexus:rpc:result")).toEqual({
      source: "nexus-host",
      type: "nexus:rpc:result",
      id: "t1",
      ok: false,
      error: { code: BRIDGE_ERROR_CODES.timeout, message: "RPC 请求超时（60 秒）" },
    });
    deferred.resolve?.({ status: 200, body: { late: true } });
    await flushAsync();
    expect(h.postsOfType("nexus:rpc:result")).toHaveLength(1);
  });

  it("重复 RPC id 在途 → 拒绝；首个完成后同 id 可再次使用", async () => {
    const deferred: { resolve: ((value: { status: number; body: unknown }) => void) | null } = {
      resolve: null,
    };
    const h = readyHarness({
      requestApi: () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        }),
    });
    h.emit(rpc("dup", "GET", "/api/v1/sessions"));
    h.emit(rpc("dup", "GET", "/api/v1/sessions"));
    expect(h.apiCalls).toHaveLength(1);
    expect(lastPost(h, "nexus:rpc:result")).toMatchObject({
      id: "dup",
      ok: false,
      error: { code: BRIDGE_ERROR_CODES.rejected },
    });

    deferred.resolve?.({ status: 200, body: { ok: 1 } });
    await flushAsync();
    const results = h.postsOfType("nexus:rpc:result");
    expect(results).toHaveLength(2);
    expect(results[1]).toMatchObject({ id: "dup", ok: true, status: 200 });

    h.setRequestApi(async () => ({ status: 201, body: { again: true } }));
    h.emit(rpc("dup", "GET", "/api/v1/sessions"));
    await flushAsync();
    expect(h.apiCalls).toHaveLength(2);
    expect(lastPost(h, "nexus:rpc:result")).toMatchObject({ id: "dup", ok: true, status: 201 });
  });

  it("RPC 响应超过 8 MiB 或不可序列化 → BRIDGE_REJECTED", async () => {
    const h = readyHarness({
      requestApi: async () => ({ status: 200, body: "x".repeat(8 * 1024 * 1024 + 1) }),
    });
    h.emit(rpc("big", "GET", "/api/v1/sessions"));
    await flushAsync();
    expect(lastPost(h, "nexus:rpc:result")).toMatchObject({
      id: "big",
      ok: false,
      error: { code: BRIDGE_ERROR_CODES.rejected },
    });

    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    h.setRequestApi(async () => ({ status: 200, body: circular }));
    h.emit(rpc("circ", "GET", "/api/v1/sessions"));
    await flushAsync();
    expect(lastPost(h, "nexus:rpc:result")).toMatchObject({
      id: "circ",
      ok: false,
      error: { code: BRIDGE_ERROR_CODES.rejected },
    });
  });
});

describe("HostBridge：订阅、事件与存储", () => {
  it("未订阅不转发；订阅后仅转发已订阅通道；非法订阅忽略；空数组取消全部", () => {
    // ready 前即使订阅也不转发
    const pending = createHarness();
    pending.bridge.start();
    pending.emit(packMessage("nexus:subscribe", { channels: ["session"] }));
    pending.bridge.sendEvent("session", { seq: 0 });
    expect(pending.posted.filter((m) => m["type"] !== "nexus:init")).toHaveLength(0);
    pending.emit(hello());
    pending.posted.length = 0;
    expect(pending.bridge.getSubscriptions()).toEqual(["session"]);
    pending.bridge.sendEvent("session", { seq: 1 });
    expect(pending.postsOfType("nexus:event")).toHaveLength(1);

    const h = readyHarness();
    h.bridge.sendEvent("session", { type: "evt" });
    expect(h.posted).toHaveLength(0);

    h.emit(packMessage("nexus:subscribe", { channels: ["session", "team"] }));
    expect(h.bridge.getSubscriptions()).toEqual(["session", "team"]);
    h.bridge.sendEvent("session", { seq: 1 });
    h.bridge.sendEvent("team", { seq: 2 });
    h.bridge.sendEvent("mission", { seq: 3 });
    expect(h.posted).toEqual([
      { source: "nexus-host", type: "nexus:event", channel: "session", event: { seq: 1 } },
      { source: "nexus-host", type: "nexus:event", channel: "team", event: { seq: 2 } },
    ]);

    // 非法订阅：保持原订阅并 log warn
    h.emit(packMessage("nexus:subscribe", { channels: "session" }));
    h.emit(packMessage("nexus:subscribe", { channels: ["session", "bogus"] }));
    h.emit(packMessage("nexus:subscribe", { channels: [1] }));
    expect(h.bridge.getSubscriptions()).toEqual(["session", "team"]);
    expect(h.logs.some((entry) => entry.level === "warn")).toBe(true);

    // 覆盖语义
    h.emit(packMessage("nexus:subscribe", { channels: ["mission"] }));
    expect(h.bridge.getSubscriptions()).toEqual(["mission"]);

    // 空数组取消全部
    h.emit(packMessage("nexus:subscribe", { channels: [] }));
    expect(h.bridge.getSubscriptions()).toEqual([]);
    h.posted.length = 0;
    h.bridge.sendEvent("mission", { seq: 4 });
    expect(h.posted).toHaveLength(0);
  });

  it("nexus:storage：get/set/remove/clear 调用 deps.storage 并回 nexus:storage:result", () => {
    const h = readyHarness();
    h.emit(packMessage("nexus:storage", { id: "s1", op: "get", key: "layout" }));
    expect(lastPost(h, "nexus:storage:result")).toEqual({
      source: "nexus-host",
      type: "nexus:storage:result",
      id: "s1",
      ok: true,
      value: undefined,
    });

    h.emit(
      packMessage("nexus:storage", {
        id: "s2",
        op: "set",
        key: "layout",
        value: { sidebar: "collapsed" },
      }),
    );
    expect(lastPost(h, "nexus:storage:result")).toEqual({
      source: "nexus-host",
      type: "nexus:storage:result",
      id: "s2",
      ok: true,
      value: undefined,
    });
    expect(h.storageMap.get("layout")).toEqual({ sidebar: "collapsed" });

    h.emit(packMessage("nexus:storage", { id: "s3", op: "get", key: "layout" }));
    expect(lastPost(h, "nexus:storage:result")).toEqual({
      source: "nexus-host",
      type: "nexus:storage:result",
      id: "s3",
      ok: true,
      value: { sidebar: "collapsed" },
    });

    h.emit(packMessage("nexus:storage", { id: "s4", op: "remove", key: "layout" }));
    h.emit(packMessage("nexus:storage", { id: "s5", op: "get", key: "layout" }));
    expect(lastPost(h, "nexus:storage:result")).toEqual({
      source: "nexus-host",
      type: "nexus:storage:result",
      id: "s5",
      ok: true,
      value: undefined,
    });

    h.emit(packMessage("nexus:storage", { id: "s6", op: "clear" }));
    expect(lastPost(h, "nexus:storage:result")).toEqual({
      source: "nexus-host",
      type: "nexus:storage:result",
      id: "s6",
      ok: true,
      value: undefined,
    });
    expect(h.storageCalls).toEqual([
      { op: "get", key: "layout" },
      { op: "set", key: "layout", value: { sidebar: "collapsed" } },
      { op: "get", key: "layout" },
      { op: "remove", key: "layout" },
      { op: "get", key: "layout" },
      { op: "clear" },
    ]);
  });

  it("nexus:storage：非法 id / op / key 拒绝；deps.storage 抛错 → ok:false NXC-UI_PACK-STORAGE", () => {
    const h = readyHarness();
    h.emit(packMessage("nexus:storage", { id: "s1", op: "get", key: "" }));
    expect(lastPost(h, "nexus:storage:result")).toMatchObject({
      id: "s1",
      ok: false,
      error: { code: BRIDGE_ERROR_CODES.storage },
    });
    h.emit(packMessage("nexus:storage", { id: "s2", op: "delete", key: "a" }));
    expect(lastPost(h, "nexus:storage:result")).toMatchObject({
      id: "s2",
      ok: false,
      error: { code: BRIDGE_ERROR_CODES.storage },
    });
    h.emit(packMessage("nexus:storage", { id: "s3", op: "get", key: "k".repeat(201) }));
    expect(lastPost(h, "nexus:storage:result")).toMatchObject({
      id: "s3",
      ok: false,
      error: { code: BRIDGE_ERROR_CODES.storage },
    });
    h.emit(packMessage("nexus:storage", { id: "", op: "get", key: "a" }));
    expect(lastPost(h, "nexus:storage:result")).toMatchObject({
      id: "",
      ok: false,
      error: { code: BRIDGE_ERROR_CODES.storage },
    });
    h.emit(packMessage("nexus:storage", { id: "s4", op: "set" }));
    expect(lastPost(h, "nexus:storage:result")).toMatchObject({
      id: "s4",
      ok: false,
      error: { code: BRIDGE_ERROR_CODES.storage },
    });
    expect(h.storageCalls).toHaveLength(0);

    h.failStorage(new Error("localStorage 满了"));
    h.emit(packMessage("nexus:storage", { id: "s5", op: "set", key: "a", value: 1 }));
    expect(lastPost(h, "nexus:storage:result")).toMatchObject({
      id: "s5",
      ok: false,
      error: { code: BRIDGE_ERROR_CODES.storage, message: "localStorage 满了" },
    });
    h.emit(packMessage("nexus:storage", { id: "s6", op: "clear" }));
    expect(lastPost(h, "nexus:storage:result")).toMatchObject({
      id: "s6",
      ok: false,
      error: { code: BRIDGE_ERROR_CODES.storage },
    });
  });
});

describe("HostBridge：宿主能力与生命周期", () => {
  it("set-title / open-manager / reload / notify / log 调用对应 deps 并做长度限制", () => {
    const h = readyHarness();
    h.emit(packMessage("nexus:set-title", { title: "新标题" }));
    expect(h.titles).toEqual(["新标题"]);
    h.emit(packMessage("nexus:set-title", { title: "t".repeat(201) }));
    h.emit(packMessage("nexus:set-title", { title: 123 }));
    expect(h.titles).toEqual(["新标题"]);

    h.emit(packMessage("nexus:open-manager"));
    h.emit(packMessage("nexus:reload"));
    expect(h.counters.openManager).toBe(1);
    expect(h.counters.reload).toBe(1);

    h.emit(packMessage("nexus:notify", { title: "构建完成", body: "所有任务已结束" }));
    h.emit(packMessage("nexus:notify", { title: "a".repeat(300), body: "b".repeat(1500) }));
    h.emit(packMessage("nexus:notify", { title: "仅标题" }));
    h.emit(packMessage("nexus:notify", { title: "", body: "无标题" }));
    h.emit(packMessage("nexus:notify", { title: "坏 body", body: 42 }));
    expect(h.notifications).toEqual([
      { title: "构建完成", body: "所有任务已结束" },
      { title: "a".repeat(200), body: "b".repeat(1000) },
      { title: "仅标题", body: undefined },
    ]);

    h.emit(packMessage("nexus:log", { level: "debug", message: "d" }));
    h.emit(packMessage("nexus:log", { level: "info", message: "i" }));
    h.emit(packMessage("nexus:log", { level: "warn", message: "w" }));
    h.emit(packMessage("nexus:log", { level: "error", message: "e" }));
    h.emit(packMessage("nexus:log", { level: "verbose", message: "m".repeat(2100) }));
    h.emit(packMessage("nexus:log", { level: "info", message: 123 }));
    const logEntries = h.logs.filter(
      (entry) =>
        entry.message === "d" ||
        entry.message === "i" ||
        entry.message === "w" ||
        entry.message === "e" ||
        (entry.message.startsWith("mmm") && entry.message.includes("m")),
    );
    expect(logEntries).toEqual([
      { level: "debug", message: "d" },
      { level: "info", message: "i" },
      { level: "warn", message: "w" },
      { level: "error", message: "e" },
      { level: "info", message: "m".repeat(2000) },
    ]);
  });

  it("nexus:open-external：仅允许 http/https，拒绝 javascript:/file:/data: 与非法 URL", () => {
    const h = readyHarness();
    for (const url of ["https://example.com/a?b=1", "http://localhost:8080/x"]) {
      h.emit(packMessage("nexus:open-external", { url }));
    }
    for (const url of [
      "javascript:alert(1)",
      "file:///C:/Windows/win.ini",
      "data:text/html,<b>x</b>",
      "ftp://example.com",
      "not a url",
      "",
      42,
      undefined,
    ]) {
      h.emit(packMessage("nexus:open-external", { url }));
    }
    expect(h.externals).toEqual(["https://example.com/a?b=1", "http://localhost:8080/x"]);
  });

  it("notifyTheme / notifyLocale 更新上下文并推送，再次 hello 的 init 带最新值", () => {
    const h = createHarness();
    h.bridge.start();
    h.emit(hello());
    h.posted.length = 0;

    h.bridge.notifyTheme("light", { "--nx-accent": "#123456" });
    expect(lastPost(h, "nexus:theme")).toEqual({
      source: "nexus-host",
      type: "nexus:theme",
      reduceMotion: false, motionIntensity: 2, soundEnabled: true,
      theme: "light",
      tokens: { "--nx-accent": "#123456" },
    });
    h.bridge.notifyLocale("en-US");
    expect(lastPost(h, "nexus:locale")).toEqual({
      source: "nexus-host",
      type: "nexus:locale",
      locale: "en-US",
    });

    h.emit(hello());
    const init = lastPost(h, "nexus:init");
    const context = init["context"] as {
      host: { theme: string; themeTokens: Record<string, string> | null; locale: string };
    };
    expect(context.host.theme).toBe("light");
    expect(context.host.themeTokens).toEqual({ "--nx-accent": "#123456" });
    expect(context.host.locale).toBe("en-US");

    h.bridge.notifyTheme("dark", null);
    expect(lastPost(h, "nexus:theme")).toEqual({
      source: "nexus-host",
      type: "nexus:theme",
      reduceMotion: false, motionIntensity: 2, soundEnabled: true,
      theme: "dark",
      tokens: null,
    });
  });

  it("处理异常绝不抛出：deps 回调抛错被吞掉并 log warn", () => {
    const h = readyHarness();
    h.failOpenManager(new Error("宿主回调炸了"));
    expect(() => {
      h.emit(packMessage("nexus:open-manager"));
    }).not.toThrow();
    expect(h.counters.openManager).toBe(1);
    expect(
      h.logs.some((entry) => entry.level === "warn" && entry.message.includes("宿主回调炸了")),
    ).toBe(true);
  });

  it("dispose()：解绑、清看门狗与 RPC 定时器、置 disposed，之后不再 post", async () => {
    const deferred: { resolve: ((value: { status: number; body: unknown }) => void) | null } = {
      resolve: null,
    };
    const h = createHarness({
      timeoutMs: 5000,
      requestApi: () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        }),
    });
    h.bridge.start();
    h.emit(hello());
    h.emit(rpc("p1", "GET", "/api/v1/sessions"));
    h.emit(packMessage("nexus:subscribe", { channels: ["session"] }));
    expect(h.timers.pending()).toBe(1);
    h.posted.length = 0;

    h.bridge.dispose();
    expect(h.bridge.getStatus()).toBe("disposed");
    expect(h.counters.unsubscribed).toBe(1);
    expect(h.timers.pending()).toBe(0);
    expect(h.clearCalls).toHaveLength(2);
    expect(h.statuses[h.statuses.length - 1]).toBe("disposed");
    expect(h.listeners).toHaveLength(0);

    h.bridge.sendEvent("session", { x: 1 });
    h.bridge.notifyTheme("light", null);
    h.bridge.notifyLocale("en-US");
    h.emit(hello());
    h.timers.advance(120_000);
    deferred.resolve?.({ status: 200, body: { late: true } });
    await flushAsync();
    expect(h.posted).toHaveLength(0);

    // 幂等
    h.bridge.dispose();
    h.bridge.start();
    expect(h.counters.unsubscribed).toBe(1);
    expect(h.bridge.getStatus()).toBe("disposed");

    // 未 hello 时 dispose 也会清看门狗
    const pendingWatchdog = createHarness({ timeoutMs: 5000 });
    pendingWatchdog.bridge.start();
    expect(pendingWatchdog.timers.pending()).toBe(1);
    pendingWatchdog.bridge.dispose();
    expect(pendingWatchdog.timers.pending()).toBe(0);
    pendingWatchdog.timers.advance(5000);
    expect(pendingWatchdog.counters.timeout).toBe(0);
  });
});

describe("HostBridge：纯函数 helper", () => {
  it("resolveIframeSrc：按 start_path 拼接，entry 已含 # 时保持原样", () => {
    expect(resolveIframeSrc({ entry_url: "/p/index.html?gen=2", start_path: "#/home" })).toBe(
      "/p/index.html?gen=2#/home",
    );
    expect(
      resolveIframeSrc({ entry_url: "/p/index.html?gen=2#/existing", start_path: "#/home" }),
    ).toBe("/p/index.html?gen=2#/existing");
    expect(resolveIframeSrc({ entry_url: "/p/index.html?gen=2", start_path: null })).toBe(
      "/p/index.html?gen=2",
    );
    expect(resolveIframeSrc({ entry_url: "/p/index.html?gen=2", start_path: "" })).toBe(
      "/p/index.html?gen=2",
    );
    expect(resolveIframeSrc({ entry_url: "/index.html" })).toBe("/index.html");
  });

  it("isManagerHotkey：仅 Ctrl+Shift+U/u 命中", () => {
    expect(isManagerHotkey({ ctrlKey: true, shiftKey: true, key: "U" })).toBe(true);
    expect(isManagerHotkey({ ctrlKey: true, shiftKey: true, key: "u" })).toBe(true);
    expect(isManagerHotkey({ ctrlKey: true, shiftKey: false, key: "U" })).toBe(false);
    expect(isManagerHotkey({ ctrlKey: false, shiftKey: true, key: "U" })).toBe(false);
    expect(isManagerHotkey({ ctrlKey: true, shiftKey: true, key: "K" })).toBe(false);
  });

  it("validateExternalUrl：仅 http/https", () => {
    expect(validateExternalUrl("https://example.com/x")).toBe("https://example.com/x");
    expect(validateExternalUrl("http://localhost:8080")).toBe("http://localhost:8080");
    expect(validateExternalUrl("javascript:alert(1)")).toBeNull();
    expect(validateExternalUrl("file:///C:/x")).toBeNull();
    expect(validateExternalUrl("data:text/html,x")).toBeNull();
    expect(validateExternalUrl("ftp://example.com")).toBeNull();
    expect(validateExternalUrl("/relative")).toBeNull();
    expect(validateExternalUrl("not a url")).toBeNull();
    expect(validateExternalUrl(123)).toBeNull();
    expect(validateExternalUrl("")).toBeNull();
  });

  it("validateRpcPath：合法路径返回 null，非法返回原因", () => {
    expect(validateRpcPath("/api/v1/sessions")).toBeNull();
    expect(validateRpcPath("/api/v1/sessions/s-1/messages?limit=10")).toBeNull();
    expect(validateRpcPath("/api/v1/ui-packs")).not.toBeNull();
    expect(validateRpcPath("/api/v1/ui-packs/x/activate")).not.toBeNull();
    expect(validateRpcPath("/api/v1/%2e%2e/x")).not.toBeNull();
    expect(validateRpcPath("/api/v1/../x")).not.toBeNull();
    expect(validateRpcPath("http://evil")).not.toBeNull();
    expect(validateRpcPath("/other")).not.toBeNull();
    expect(validateRpcPath(42)).not.toBeNull();
  });

  it("formatErrorEnvelope：解析错误信封 code: message，缺失回退", () => {
    expect(
      formatErrorEnvelope(
        { error: { code: "NXC-UI_PACK-INVALID", message: "ZIP 损坏", hint: "重新打包" } },
        "失败",
      ),
    ).toBe("NXC-UI_PACK-INVALID: ZIP 损坏");
    expect(formatErrorEnvelope({ error: { message: "只有消息" } }, "失败")).toBe("只有消息");
    expect(formatErrorEnvelope({ error: { code: "ONLY_CODE" } }, "失败")).toBe("ONLY_CODE");
    expect(formatErrorEnvelope(undefined, "失败")).toBe("失败");
    expect(formatErrorEnvelope("<html>", "失败")).toBe("失败");
  });
});

describe("HostBridge：音频与动效", () => {
  it("仅当前已握手窗口可投递七个符号，路径和多余字段无效，单向不回执", () => {
    const sounds: string[] = [];
    const h = createHarness({ onSound: (key) => sounds.push(key) });
    h.bridge.start();
    h.emit(packMessage("nexus:play-sound", { key: "click" }));
    h.emit(hello());
    h.posted.length = 0;
    for (const key of ["click", "boot", "hover", "notify", "success", "error", "tab-switch", "../x.wav", "constructor", null]) {
      h.emit(packMessage("nexus:play-sound", { key }));
    }
    h.emit(packMessage("nexus:play-sound", { key: "boot", path: "/no" }));
    h.emit(packMessage("nexus:play-sound", { key: "click" }), {});
    expect(sounds).toEqual(["click", "boot", "hover", "notify", "success", "error", "tab-switch"]);
    expect(h.posted).toEqual([]);
    h.bridge.deactivate();
    expect(h.postsOfType("nexus:deactivate")).toHaveLength(1);
  });
  it("通知音只在通知校验成功后触发", () => {
    const sounds: string[] = [];
    const onSound = (key: string) => sounds.push(key);
    readyHarness({ onSound, capabilities: [] }).emit(packMessage("nexus:notify", { title: "Hello" }));
    const h = readyHarness({ onSound });
    h.emit(packMessage("nexus:notify", { title: "" }));
    h.emit(packMessage("nexus:notify", { title: "Hello" }));
    expect(sounds).toEqual(["notify"]);
  });
  it("减少动效覆盖绚丽档，重新握手保留更新", () => {
    const h = readyHarness();
    h.bridge.notifyMotion(true, 3);
    h.bridge.notifyMotion(true, 1);
    h.bridge.notifyTheme("light", null, false);
    expect(h.postsOfType("nexus:motion")).toEqual([{ source: "nexus-host", type: "nexus:motion", reduceMotion: true, motionIntensity: 0 }]);
    h.emit(hello());
    expect(lastPost(h, "nexus:init")).toMatchObject({ context: { host: { reduceMotion: true, motionIntensity: 0, soundEnabled: false } } });
  });
});
