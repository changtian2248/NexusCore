import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BUILTIN_UI_PACK_ENTRY_URL,
  BUILTIN_UI_PACK_ID,
  BUILTIN_UI_PACK_VERSION,
  ERROR_AREAS,
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  UI_PACK_BRIDGE_CHANNELS,
  UI_PACK_CAPABILITIES,
  UI_PACK_HOST_VERSION,
  UI_PACK_MANIFEST_FILE,
  UI_PACK_PROTOCOL_VERSION,
  UI_PACK_RPC_METHODS,
  UI_PACK_SCHEMA_VERSION,
  UI_PACK_SOURCES,
  uiPackActivateResponseSchema,
  uiPackActiveResponseSchema,
  uiPackActiveSchema,
  uiPackBootSchema,
  uiPackBootViewSchema,
  uiPackBridgeChannelSchema,
  uiPackCapabilitySchema,
  uiPackDeleteResponseSchema,
  uiPackHostContextSchema,
  uiPackIdSchema,
  uiPackImportBodySchema,
  uiPackImportResponseSchema,
  uiPackListResponseSchema,
  uiPackManifestSchema,
  uiPackReloadResponseSchema,
  uiPackRpcMethodSchema,
  uiPackSafeRelativePathSchema,
  uiPackSourceSchema,
  uiPackVersionSchema,
  uiPackViewSchema,
} from "../src/index.js";

const minimalManifest = {
  schema_version: 1,
  id: "com.example.mini",
  name: "Mini Pack",
  version: "0.1.0",
  entry: "index.html",
  ui_protocol: 1,
};

const fullManifest = {
  schema_version: 1,
  id: "com.example.hello",
  name: "Hello Pack",
  version: "1.0.0",
  description: "一个演示启动动画与自有路由的 UI 包",
  author: "your-name",
  entry: "index.html",
  icon: "icon.svg",
  ui_protocol: 1,
  min_host_version: "0.1.0",
  capabilities: ["read-sessions", "events", "storage", "notifications", "external-links"],
  boot: { timeout_ms: 15000, background: "#0b0f14" },
  start_path: "#/home",
  theme: { tokens: { "--nx-accent": "#6b9bff" } },
  meta: {},
};

const viewSample = {
  id: "com.example.hello",
  name: "Hello Pack",
  version: "1.0.0",
  description: "一个演示启动动画与自有路由的 UI 包",
  author: "your-name",
  builtin: false,
  entry: "index.html",
  ui_protocol: 1,
  capabilities: ["read-sessions", "events"],
  boot: { timeout_ms: 15000, background: "#0b0f14" },
  start_path: "#/home",
  icon: "icon.svg",
  source: "zip",
  size_bytes: 1024,
  generation: 1,
  installed_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  source_path: null,
  capabilities_confirmed: true,
  capabilities_confirmed_at: "2026-01-01T00:00:00.000Z",
};

const activeSample = {
  id: "com.example.hello",
  builtin: false,
  name: "Hello Pack",
  version: "1.0.0",
  description: "一个演示启动动画与自有路由的 UI 包",
  entry_url: "/api/v1/ui-packs/com.example.hello/files/index.html?gen=1",
  generation: 1,
  ui_protocol: 1,
  capabilities: ["read-sessions", "events"],
  boot: { timeout_ms: 15000, background: "#0b0f14" },
  start_path: "#/home",
  source: "zip",
  size_bytes: 1024,
  updated_at: "2026-01-01T00:00:00.000Z",
  manifest: fullManifest,
  capabilities_confirmed: true,
  capabilities_confirmed_at: "2026-01-01T00:00:00.000Z",
};

const hostContextSample = {
  protocol: 1,
  pack: {
    id: "com.example.hello",
    name: "Hello Pack",
    version: "1.0.0",
    capabilities: ["read-sessions", "events"],
  },
  host: {
    version: "0.1.0",
    locale: "zh-CN",
    theme: "dark",
    themeTokens: { "--nx-accent": "#6b9bff" },
  },
  generation: 2,
  entryUrl: "/api/v1/ui-packs/com.example.hello/files/index.html?gen=2#/home",
  startPath: "#/home",
};

describe("UI 包常量与枚举", () => {
  it("导出冻结常量与枚举取值", () => {
    assert.equal(UI_PACK_SCHEMA_VERSION, 2);
    assert.equal(UI_PACK_PROTOCOL_VERSION, 1);
    assert.equal(UI_PACK_MANIFEST_FILE, "nexus-ui-pack.json");
    assert.equal(BUILTIN_UI_PACK_ID, "nexus-default");
    assert.equal(BUILTIN_UI_PACK_VERSION, "0.1.0");
    assert.equal(BUILTIN_UI_PACK_ENTRY_URL, "/index.html");
    assert.equal(UI_PACK_HOST_VERSION, "0.1.0");
    // C4：笼统的 api 废了，十项逐项能力，REST 白名单全是只读。
    assert.deepEqual([...UI_PACK_CAPABILITIES], [
      "read-sessions", "read-teams", "read-missions", "read-usage", "read-harnesses",
      "read-notifications", "events", "storage", "notifications", "external-links",
    ]);
    assert.equal(uiPackCapabilitySchema.safeParse("api").success, false, "视图层不认旧 api");
    assert.deepEqual([...UI_PACK_SOURCES], ["builtin", "zip", "directory"]);
    assert.deepEqual([...UI_PACK_BRIDGE_CHANNELS], ["session", "team", "mission"]);
    assert.deepEqual([...UI_PACK_RPC_METHODS], ["GET", "POST", "PATCH", "PUT", "DELETE"]);
    assert.equal(uiPackCapabilitySchema.safeParse("storage").success, true);
    assert.equal(uiPackCapabilitySchema.safeParse("shell").success, false);
    assert.equal(uiPackSourceSchema.safeParse("directory").success, true);
    assert.equal(uiPackSourceSchema.safeParse("git").success, false);
    assert.equal(uiPackBridgeChannelSchema.safeParse("mission").success, true);
    assert.equal(uiPackBridgeChannelSchema.safeParse("system").success, false);
    assert.equal(uiPackRpcMethodSchema.safeParse("PATCH").success, true);
    assert.equal(uiPackRpcMethodSchema.safeParse("get").success, false);
  });
});

describe("uiPackManifestSchema", () => {
  it("合法完整 manifest 与最小 manifest 解析通过", () => {
    const full = uiPackManifestSchema.parse(fullManifest);
    assert.equal(full.id, "com.example.hello");
    assert.equal(full.boot?.timeout_ms, 15000);
    assert.equal(full.capabilities?.length, 5);

    const minimal = uiPackManifestSchema.parse(minimalManifest);
    assert.equal(minimal.meta, undefined);
    assert.equal(minimal.boot, undefined);
    assert.equal(minimal.capabilities, undefined);
    assert.equal(minimal.icon, undefined);
    assert.equal(minimal.description, undefined);
    assert.equal(minimal.theme, undefined);
  });

  it("拒绝错误的 schema_version / ui_protocol 与未知字段", () => {
    assert.equal(uiPackManifestSchema.safeParse({ ...fullManifest, schema_version: 3 }).success, false);
    assert.equal(uiPackManifestSchema.safeParse({ ...fullManifest, ui_protocol: 2 }).success, false);
    assert.equal(uiPackManifestSchema.safeParse({ ...fullManifest, extra: true }).success, false);
    assert.equal(uiPackManifestSchema.safeParse(minimalManifest).success, true);
  });

  it("校验包 id", () => {
    for (const id of ["com.example.hello", "nexus-default", "a".repeat(64)]) {
      assert.equal(uiPackIdSchema.safeParse(id).success, true, `应接受 ${id}`);
    }
    for (const id of ["Com.example.hello", "a", "", "has space", "bad/slash", "a".repeat(65)]) {
      assert.equal(uiPackIdSchema.safeParse(id).success, false, `应拒绝 ${JSON.stringify(id)}`);
    }
  });

  it("校验版本号", () => {
    for (const version of ["1.0.0", "1.2.3-beta.1+build5"]) {
      assert.equal(uiPackVersionSchema.safeParse(version).success, true, `应接受 ${version}`);
    }
    for (const version of ["1.0", "v1.0.0", ""]) {
      assert.equal(uiPackVersionSchema.safeParse(version).success, false, `应拒绝 ${JSON.stringify(version)}`);
    }
  });

  it("校验入口 entry", () => {
    for (const entry of ["index.html", "web/index.html"]) {
      assert.equal(
        uiPackManifestSchema.safeParse({ ...minimalManifest, entry }).success,
        true,
        `应接受 ${entry}`,
      );
    }
    for (const entry of [
      "../index.html",
      "/index.html",
      "a\\b.html",
      "C:/x.html",
      "./index.html",
      "index.htm",
    ]) {
      assert.equal(
        uiPackManifestSchema.safeParse({ ...minimalManifest, entry }).success,
        false,
        `应拒绝 ${entry}`,
      );
    }
  });

  it("icon 与安全相对路径校验", () => {
    for (const path of ["icon.svg", "assets/icons/app.png", "a/b/c.html"]) {
      assert.equal(uiPackSafeRelativePathSchema.safeParse(path).success, true, `应接受 ${path}`);
    }
    for (const path of [
      "..",
      "a/../b",
      "a//b",
      "a/\0b",
      "",
      "/abs/path",
      "back\\slash",
      "C:drive",
      ".",
      "./a",
    ]) {
      assert.equal(
        uiPackSafeRelativePathSchema.safeParse(path).success,
        false,
        `应拒绝 ${JSON.stringify(path)}`,
      );
    }
    assert.equal(
      uiPackManifestSchema.safeParse({ ...minimalManifest, icon: "icons/../icon.svg" }).success,
      false,
    );
    assert.equal(
      uiPackManifestSchema.safeParse({ ...minimalManifest, icon: "icon.svg" }).success,
      true,
    );
  });

  it("校验 boot 边界与未知字段", () => {
    assert.equal(uiPackBootSchema.safeParse({}).success, true);
    assert.equal(uiPackBootSchema.safeParse({ background: "#000" }).success, true);
    assert.equal(uiPackBootSchema.safeParse({ timeout_ms: 1000 }).success, true);
    assert.equal(uiPackBootSchema.safeParse({ timeout_ms: 120000 }).success, true);
    assert.equal(uiPackBootSchema.safeParse({ timeout_ms: 999 }).success, false);
    assert.equal(uiPackBootSchema.safeParse({ timeout_ms: 120001 }).success, false);
    assert.equal(uiPackBootSchema.safeParse({ timeout_ms: 1500.5 }).success, false);
    assert.equal(uiPackBootSchema.safeParse({ background: "x".repeat(101) }).success, false);
    assert.equal(uiPackBootSchema.safeParse({ timeout_ms: 1000, extra: 1 }).success, false);
  });

  it("校验 capabilities", () => {
    assert.equal(
      uiPackManifestSchema.safeParse({ ...minimalManifest, capabilities: ["api"] }).success,
      true,
    );
    assert.equal(
      uiPackManifestSchema.safeParse({
        ...minimalManifest,
        capabilities: ["api", "events", "storage", "notifications", "external-links"],
      }).success,
      true,
    );
    assert.equal(
      uiPackManifestSchema.safeParse({ ...minimalManifest, capabilities: ["shell"] }).success,
      false,
    );
    assert.equal(
      uiPackManifestSchema.safeParse({
        ...minimalManifest,
        capabilities: ["events", "events", "storage", "notifications", "external-links", "read-sessions"],
      }).success,
      false,
    );
    assert.equal(
      uiPackManifestSchema.safeParse({ ...minimalManifest, capabilities: "api" }).success,
      false,
    );
  });

  it("校验 meta 32KB 上限与 theme tokens", () => {
    assert.equal(
      uiPackManifestSchema.safeParse({ ...fullManifest, meta: { blob: "x".repeat(33000) } }).success,
      false,
    );
    assert.equal(
      uiPackManifestSchema.safeParse({ ...minimalManifest, meta: { k: "v", n: 1 } }).success,
      true,
    );
    assert.equal(
      uiPackManifestSchema.safeParse({
        ...minimalManifest,
        theme: { tokens: { "--nx-accent": "#6b9bff" } },
      }).success,
      true,
    );
    assert.equal(
      uiPackManifestSchema.safeParse({
        ...minimalManifest,
        theme: { tokens: { "--nx-accent": 123 } },
      }).success,
      false,
    );
    assert.equal(
      uiPackManifestSchema.safeParse({
        ...minimalManifest,
        theme: { tokens: {}, extra: true },
      }).success,
      false,
    );
  });
});

describe("UI 包视图与响应 schema", () => {
  it("合法视图样本解析通过", () => {
    const view = uiPackViewSchema.parse(viewSample);
    assert.equal(view.id, "com.example.hello");
    assert.equal(view.boot.timeout_ms, 15000);
    assert.equal(view.source, "zip");

    const builtinView = uiPackViewSchema.parse({
      ...viewSample,
      id: "nexus-default",
      builtin: true,
      source: "builtin",
      installed_at: null,
      source_path: null,
    });
    assert.equal(builtinView.builtin, true);

    const bootView = uiPackBootViewSchema.parse({ timeout_ms: 15000, background: null });
    assert.equal(bootView.background, null);
    assert.equal(uiPackBootViewSchema.safeParse({ timeout_ms: 15000, background: null, x: 1 }).success, false);
  });

  it("视图 schema 拒绝缺字段、未知字段、负 size 与 0 generation", () => {
    const { size_bytes: _size, ...missingSize } = viewSample;
    void _size;
    assert.equal(uiPackViewSchema.safeParse(missingSize).success, false);
    assert.equal(uiPackViewSchema.safeParse({ ...viewSample, extra: 1 }).success, false);
    assert.equal(uiPackViewSchema.safeParse({ ...viewSample, size_bytes: -1 }).success, false);
    assert.equal(uiPackViewSchema.safeParse({ ...viewSample, generation: 0 }).success, false);
  });

  it("合法激活包样本解析通过，非法样本被拒绝", () => {
    const active = uiPackActiveSchema.parse(activeSample);
    assert.equal(active.ui_protocol, 1);
    assert.equal(active.manifest?.id, "com.example.hello");

    const builtinActive = uiPackActiveSchema.parse({
      ...activeSample,
      id: "nexus-default",
      builtin: true,
      source: "builtin",
      entry_url: "/index.html",
      manifest: null,
    });
    assert.equal(builtinActive.manifest, null);

    const { entry_url: _entryUrl, ...missingEntryUrl } = activeSample;
    void _entryUrl;
    assert.equal(uiPackActiveSchema.safeParse(missingEntryUrl).success, false);
    assert.equal(uiPackActiveSchema.safeParse({ ...activeSample, extra: 1 }).success, false);
    assert.equal(uiPackActiveSchema.safeParse({ ...activeSample, size_bytes: -1 }).success, false);
    assert.equal(uiPackActiveSchema.safeParse({ ...activeSample, generation: 0 }).success, false);
  });

  it("响应与请求体最小合法对象解析通过", () => {
    assert.equal(
      uiPackListResponseSchema.safeParse({ active_id: "nexus-default", packs: [viewSample] }).success,
      true,
    );
    assert.equal(uiPackActiveResponseSchema.safeParse({ active: activeSample }).success, true);
    assert.equal(
      uiPackImportResponseSchema.safeParse({ pack: viewSample, replaced: false, dropped_capabilities: [] }).success,
      true,
    );
    assert.equal(uiPackActivateResponseSchema.safeParse({ active: activeSample }).success, true);
    assert.equal(uiPackReloadResponseSchema.safeParse({ pack: viewSample }).success, true);
    assert.equal(
      uiPackDeleteResponseSchema.safeParse({ deleted: true, active_id: "nexus-default" }).success,
      true,
    );
    assert.equal(uiPackImportBodySchema.safeParse({ source_path: "/tmp/hello-pack" }).success, true);
  });

  it("响应 schema 拒绝多余字段且 deleted 必须为 true 字面量", () => {
    assert.equal(
      uiPackListResponseSchema.safeParse({ active_id: "nexus-default", packs: [], extra: 1 }).success,
      false,
    );
    assert.equal(
      uiPackActiveResponseSchema.safeParse({ active: activeSample, extra: 1 }).success,
      false,
    );
    assert.equal(
      uiPackImportResponseSchema.safeParse({ pack: viewSample, replaced: true, extra: 1 }).success,
      false,
    );
    assert.equal(
      uiPackActivateResponseSchema.safeParse({ active: activeSample, extra: 1 }).success,
      false,
    );
    assert.equal(uiPackReloadResponseSchema.safeParse({ pack: viewSample, extra: 1 }).success, false);
    assert.equal(
      uiPackDeleteResponseSchema.safeParse({ deleted: true, active_id: "nexus-default", extra: 1 })
        .success,
      false,
    );
    assert.equal(
      uiPackDeleteResponseSchema.safeParse({ deleted: false, active_id: "nexus-default" }).success,
      false,
    );
    assert.equal(uiPackDeleteResponseSchema.safeParse({ deleted: true }).success, false);
    assert.equal(uiPackImportBodySchema.safeParse({ source_path: "/tmp/x", extra: 1 }).success, false);
    assert.equal(uiPackImportBodySchema.safeParse({ source_path: "" }).success, false);
  });
});

describe("UI 包桥协议 HostContext", () => {
  it("合法 HostContext 样本解析通过", () => {
    const context = uiPackHostContextSchema.parse(hostContextSample);
    assert.equal(context.protocol, 1);
    assert.equal(context.host.theme, "dark");
    assert.equal(context.host.themeTokens?.["--nx-accent"], "#6b9bff");

    assert.equal(
      uiPackHostContextSchema.safeParse({
        ...hostContextSample,
        host: { ...hostContextSample.host, theme: "light", themeTokens: null },
        startPath: null,
      }).success,
      true,
    );
  });

  it("HostContext 拒绝非法 protocol / theme 与未知字段", () => {
    assert.equal(
      uiPackHostContextSchema.safeParse({ ...hostContextSample, protocol: 2 }).success,
      false,
    );
    assert.equal(
      uiPackHostContextSchema.safeParse({
        ...hostContextSample,
        host: { ...hostContextSample.host, theme: "blue" },
      }).success,
      false,
    );
    assert.equal(
      uiPackHostContextSchema.safeParse({ ...hostContextSample, extra: 1 }).success,
      false,
    );
    assert.equal(
      uiPackHostContextSchema.safeParse({
        ...hostContextSample,
        pack: { ...hostContextSample.pack, extra: 1 },
      }).success,
      false,
    );
    assert.equal(
      uiPackHostContextSchema.safeParse({
        ...hostContextSample,
        host: { ...hostContextSample.host, extra: 1 },
      }).success,
      false,
    );
    assert.equal(
      uiPackHostContextSchema.safeParse({ ...hostContextSample, generation: 0 }).success,
      false,
    );
  });
});

describe("UI 包错误码", () => {
  it("追加 UI_PACK 分区与三个错误码及 HTTP 状态", () => {
    assert.ok(ERROR_AREAS.includes("UI_PACK"));
    assert.equal(ERROR_AREAS.indexOf("UI_PACK"), ERROR_AREAS.indexOf("RUNTIME") + 1);
    assert.equal(ERROR_CODES.UI_PACK_NOT_FOUND, "NXC-UI_PACK-NOT_FOUND");
    assert.equal(ERROR_CODES.UI_PACK_INVALID, "NXC-UI_PACK-INVALID");
    assert.equal(ERROR_CODES.UI_PACK_CONFLICT, "NXC-UI_PACK-CONFLICT");
    assert.equal(ERROR_HTTP_STATUS[ERROR_CODES.UI_PACK_NOT_FOUND], 404);
    assert.equal(ERROR_HTTP_STATUS[ERROR_CODES.UI_PACK_INVALID], 400);
    assert.equal(ERROR_HTTP_STATUS[ERROR_CODES.UI_PACK_CONFLICT], 409);

    const keys = Object.keys(ERROR_CODES);
    assert.equal(new Set(keys).size, keys.length);
    const values = Object.values(ERROR_CODES);
    assert.equal(new Set(values).size, values.length);
    for (const code of values) {
      assert.ok(code in ERROR_HTTP_STATUS, `缺少状态映射：${code}`);
    }
  });
});

describe("UI 包清单 v2 与宿主偏好", () => {
  const audio = {
    volume: 0.8, skip_auto_boot: true,
    assets: { a: "sounds/音效.ogg" }, fallbacks: { a: "sounds/a.mp3" },
    bindings: { click: "a", "tab-switch": "a" },
  };
  const v2 = { ...minimalManifest, schema_version: 2, audio };
  it("v1 继续严格拒绝 v2 字段，v2 也不允许未知字段", () => {
    for (const change of [{ audio }, { theme_role: "fallback" }, { boot: { asset: "intro.mp4" } }]) {
      assert.equal(uiPackManifestSchema.safeParse({ ...minimalManifest, ...change }).success, false);
      assert.equal(uiPackManifestSchema.safeParse({ ...v2, ...change }).success, true);
    }
    assert.equal(uiPackManifestSchema.safeParse({ ...v2, other: 1 }).success, false);
    assert.equal(uiPackManifestSchema.safeParse({ ...v2, audio: { ...audio, other: 1 } }).success, false);
  });
  it("只认七个事件、已有资源、十个资产以内、线性增益范围", () => {
    const assets = Object.fromEntries(Array.from({ length: 11 }, (_, i) => ["x" + i, i + ".wav"]));
    for (const change of [
      { assets, bindings: {}, fallbacks: {} }, { volume: 1.01 }, { volume: -0.01 },
      { bindings: { hover: "constructor" } }, { bindings: { notify: "missing" } },
      { bindings: { custom: "a" } }, { fallbacks: { x: "x.mp3" } },
    ]) assert.equal(uiPackManifestSchema.safeParse({ ...v2, audio: { ...audio, ...change } }).success, false);
    assert.equal(uiPackManifestSchema.safeParse(v2).success, true);
  });
  it("主备音频与视频均拒绝路径穿越、远端和错误格式", () => {
    for (const path of ["../a", "/a", "C:/a", "a\\b", "a\0b", "a/./b", "x/%2e%2e/a", "http://host/a", "a?b", "a#b", "a/.. /b"]) {
      for (const key of ["assets", "fallbacks"]) {
        assert.equal(uiPackManifestSchema.safeParse({ ...v2, audio: { ...audio, [key]: { a: path + ".wav" } } }).success, false);
      }
      assert.equal(uiPackManifestSchema.safeParse({ ...v2, boot: { asset: path + ".mp4" } }).success, false);
    }
    for (const ext of ["mp4", "webm", "flac", "js", "txt"]) {
      assert.equal(uiPackManifestSchema.safeParse({ ...v2, audio: { ...audio, assets: { a: "x." + ext } } }).success, false);
    }
  });
  it("主题必须带预览色，视频时间轴必须有序且在看门狗时间内", () => {
    const theme = { tokens: { "--accent": "#F2A262", "--bg-app": "#141414", "--accent-end": "#ffffff", "--text-primary": "#fafafa" } };
    assert.equal(uiPackManifestSchema.safeParse({ ...v2, theme_role: "theme" }).success, false);
    assert.equal(uiPackManifestSchema.safeParse({ ...v2, theme_role: "theme", theme }).success, true);
    const boot = { asset: "intro.mp4", short_start_ms: 10800, hold_start_ms: 11000, end_ms: 12000 };
    assert.equal(uiPackManifestSchema.safeParse({ ...v2, boot }).success, true);
    for (const change of [{ timeout_ms: 3000 }, { short_start_ms: 12000 }, { sound: "missing" }]) {
      assert.equal(uiPackManifestSchema.safeParse({ ...v2, boot: { ...boot, ...change } }).success, false);
    }
  });
  it("旧上下文补默认值，动效只认 0–3 整数", () => {
    const { host } = uiPackHostContextSchema.parse(hostContextSample);
    assert.equal(host.motionIntensity, 2);
    assert.equal(host.soundEnabled, true);
    assert.equal(host.reduceMotion, false);
    for (const motionIntensity of [-1, 0.1, 4, true]) {
      assert.equal(uiPackHostContextSchema.safeParse({ ...hostContextSample, host: { ...host, motionIntensity } }).success, false);
    }
  });
});
