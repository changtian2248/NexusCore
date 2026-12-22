import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { after, describe, it } from "node:test";
import {
  ERROR_CODES,
  uiPackActivateResponseSchema,
  uiPackActiveResponseSchema,
  uiPackDeleteResponseSchema,
  uiPackImportResponseSchema,
  uiPackListResponseSchema,
  uiPackReloadResponseSchema,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";

const TOKEN = "test-token";
const roots: string[] = [];

after(() => {
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 个别临时目录仍被占用时不让清理拖垮整组。
    }
  }
});

interface Booted {
  app: AppHandle;
  base: string;
  dir: string;
}

interface UiPacksOption {
  now?: () => string;
  limits?: { maxEntries?: number; maxFileBytes?: number; maxTotalBytes?: number };
}

/** 真实 HTTP + 临时 dataDir；绝不读用户真实数据目录。 */
async function bootApp(options: { dir?: string; uiPacks?: UiPacksOption } = {}): Promise<Booted> {
  let dir = options.dir;
  if (dir === undefined) {
    dir = mkdtempSync(join(tmpdir(), "nexuscore-uipack-api-"));
    roots.push(dir);
  }
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    options.uiPacks !== undefined ? { uiPacks: options.uiPacks } : {},
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return { app, base: `http://127.0.0.1:${address.port}`, dir };
}

interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
  json: unknown;
}

function tryJson(text: string): unknown {
  try {
    return text === "" ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

function codeOf(json: unknown): string {
  return (json as { error?: { code?: string } } | null)?.error?.code ?? "";
}

async function requestJson(
  base: string,
  method: string,
  path: string,
  options: { body?: unknown; token?: string | null } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = {};
  if (options.token !== null) headers["authorization"] = `Bearer ${options.token ?? TOKEN}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  return readResponse(await fetch(`${base}${path}`, init));
}

async function requestRaw(
  base: string,
  method: string,
  path: string,
  options: { body?: Buffer | string; contentType?: string; token?: string | null } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = {};
  if (options.token !== null) headers["authorization"] = `Bearer ${options.token ?? TOKEN}`;
  if (options.contentType !== undefined) headers["content-type"] = options.contentType;
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    init.body = typeof options.body === "string" ? options.body : new Uint8Array(options.body);
  }
  return readResponse(await fetch(`${base}${path}`, init));
}

async function readResponse(res: Response): Promise<HttpResult> {
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: tryJson(text) };
}

/** 用原始 path 发送 GET（避免 fetch/URL 把 %2e%2e 规范化掉）。 */
function rawHttpGet(base: string, rawPath: string): Promise<HttpResult> {
  const url = new URL(base);
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      { hostname: url.hostname, port: Number(url.port), path: rawPath, method: "GET" },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const headers = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (typeof value === "string") headers.set(key, value);
            else if (Array.isArray(value)) headers.set(key, value.join(", "));
          }
          resolvePromise({ status: res.statusCode ?? 0, headers, text, json: tryJson(text) });
        });
      },
    );
    req.on("error", rejectPromise);
    req.end();
  });
}

// ── ZIP 生成 helper（与服务测试一致，不引依赖） ────────────────────────

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = -1;
  for (const byte of data) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

interface ZipSpec {
  name: string;
  data: Buffer | string;
  method?: number;
}

function buildZip(specs: ZipSpec[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const spec of specs) {
    const nameBuf = Buffer.from(spec.name, "utf8");
    const raw = Buffer.isBuffer(spec.data) ? spec.data : Buffer.from(spec.data, "utf8");
    const method = spec.method ?? 0;
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const flags = 0x0800;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const localRecord = Buffer.concat([local, nameBuf, compressed]);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    const centralRecord = Buffer.concat([central, nameBuf]);

    locals.push(localRecord);
    centrals.push(centralRecord);
    offset += localRecord.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(specs.length, 8);
  eocd.writeUInt16LE(specs.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const INDEX_HTML =
  '<!doctype html><html><body><h1>demo</h1><script src="/api/v1/ui-packs/_sdk/nexus-ui.js"></script></body></html>';

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    id: "com.example.demo",
    name: "Demo Pack",
    version: "1.0.0",
    entry: "index.html",
    ui_protocol: 1,
    ...overrides,
  };
}

function packSpecs(options: { manifest?: Record<string, unknown>; indexContent?: string } = {}): ZipSpec[] {
  return [
    {
      name: "nexus-ui-pack.json",
      data: JSON.stringify(manifest(options.manifest)),
      method: 0,
    },
    { name: "index.html", data: options.indexContent ?? INDEX_HTML, method: 8 },
    { name: "assets/app.js", data: "console.log('demo');\n", method: 0 },
    { name: "icon.svg", data: '<svg xmlns="http://www.w3.org/2000/svg"></svg>', method: 8 },
  ];
}

/** 生成一个可导入的本地目录（放在独立临时目录中，after 统一清理）。 */
function makeSourceDir(id = "com.example.dirapp"): string {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-uipack-srcdir-"));
  roots.push(dir);
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "nexus-ui-pack.json"), JSON.stringify(manifest({ id })), "utf8");
  writeFileSync(join(dir, "index.html"), INDEX_HTML, "utf8");
  writeFileSync(join(dir, "assets", "app.js"), "console.log('api');\n", "utf8");
  return dir;
}

// ── 测试主体 ────────────────────────────────────────────────────────────

describe("UI 包管理 API", () => {
  it("1. 鉴权：管理端点无 token 一律 401；SDK 与已安装包资源 GET 免 token", async () => {
    const b = await bootApp();
    try {
      assert.equal((await requestJson(b.base, "GET", "/api/v1/ui-packs", { token: null })).status, 401);
      assert.equal(
        (await requestJson(b.base, "GET", "/api/v1/ui-packs/active", { token: null })).status,
        401,
      );
      const imp = await requestJson(b.base, "POST", "/api/v1/ui-packs/import", {
        token: null,
        body: { source_path: "/tmp/whatever" },
      });
      assert.equal(imp.status, 401);
      assert.equal(codeOf(imp.json), ERROR_CODES.AUTH_UNAUTHORIZED);
      assert.equal(
        (await requestJson(b.base, "POST", "/api/v1/ui-packs/abc/activate", { token: null })).status,
        401,
      );
      assert.equal(
        (await requestJson(b.base, "DELETE", "/api/v1/ui-packs/abc", { token: null })).status,
        401,
      );

      const imported = await requestRaw(b.base, "POST", "/api/v1/ui-packs/import", {
        body: buildZip(packSpecs()),
        contentType: "application/zip",
      });
      assert.equal(imported.status, 201);
      const id = uiPackImportResponseSchema.parse(imported.json).pack.id;

      const sdk = await requestRaw(b.base, "GET", "/api/v1/ui-packs/_sdk/nexus-ui.js", {
        token: null,
      });
      assert.equal(sdk.status, 200);
      const file = await requestRaw(b.base, "GET", `/api/v1/ui-packs/${id}/files/index.html?gen=1`, {
        token: null,
      });
      assert.equal(file.status, 200);
    } finally {
      await b.app.close();
    }
  });

  it("2. 首次使用 Ember，四个内置包与恢复入口", async () => {
    const b = await bootApp();
    try {
      const listRes = await requestJson(b.base, "GET", "/api/v1/ui-packs");
      assert.equal(listRes.status, 200);
      const list = uiPackListResponseSchema.parse(listRes.json);
      assert.equal(list.active_id, "nexus-theme-ember");
      assert.deepEqual(list.packs.filter((p) => p.builtin && p.theme_role === "theme").map((p) => p.id),
        ["nexus-theme-ember", "nexus-theme-plain", "nexus-theme-abyss"]);
      assert.ok(list.packs.some((item) => item.id === "nexus-default" && item.builtin));

      const activeRes = await requestJson(b.base, "GET", "/api/v1/ui-packs/active");
      assert.equal(activeRes.status, 200);
      const active = uiPackActiveResponseSchema.parse(activeRes.json);
      assert.equal(active.active.id, "nexus-theme-ember");
      assert.equal(active.active.entry_url, "/api/v1/ui-packs/nexus-theme-ember/files/index.html?gen=1");
      assert.equal(active.active.manifest?.schema_version, 2);
      for (const pack of list.packs.filter((p) => p.builtin)) {
        const del = await requestJson(b.base, "DELETE", "/api/v1/ui-packs/" + pack.id);
        assert.equal(del.status, 400);
      }
      const fallback = await requestJson(b.base, "POST", "/api/v1/ui-packs/nexus-default/activate");
      const { active: restored } = uiPackActiveResponseSchema.parse(fallback.json);
      assert.equal(restored.id, "nexus-default");
      assert.equal(restored.entry_url, "/index.html");
      assert.equal(restored.manifest, null);
    } finally {
      await b.app.close();
    }
  });

  it("3. ZIP 上传导入：201/200、schema、覆盖 generation=2（zip 与 octet-stream）", async () => {
    const b = await bootApp();
    try {
      const first = await requestRaw(b.base, "POST", "/api/v1/ui-packs/import", {
        body: buildZip(packSpecs()),
        contentType: "application/zip",
      });
      assert.equal(first.status, 201);
      const parsed = uiPackImportResponseSchema.parse(first.json);
      assert.equal(parsed.replaced, false);
      assert.equal(parsed.pack.id, "com.example.demo");
      assert.equal(parsed.pack.generation, 1);
      assert.equal(parsed.pack.source, "zip");

      const second = await requestRaw(b.base, "POST", "/api/v1/ui-packs/import", {
        body: buildZip(packSpecs({ manifest: { version: "2.0.0" } })),
        contentType: "application/octet-stream",
      });
      assert.equal(second.status, 200);
      const parsed2 = uiPackImportResponseSchema.parse(second.json);
      assert.equal(parsed2.replaced, true);
      assert.equal(parsed2.pack.generation, 2);
      assert.equal(parsed2.pack.version, "2.0.0");
    } finally {
      await b.app.close();
    }
  });

  it("4. 目录导入：JSON source_path 201/200、不存在 404、坏 JSON/未知字段 400", async () => {
    const b = await bootApp();
    try {
      const src = makeSourceDir();
      const ok = await requestJson(b.base, "POST", "/api/v1/ui-packs/import", {
        body: { source_path: src },
      });
      assert.equal(ok.status, 201);
      const parsed = uiPackImportResponseSchema.parse(ok.json);
      assert.equal(parsed.pack.source, "directory");
      assert.equal(parsed.pack.source_path, src);

      const again = await requestJson(b.base, "POST", "/api/v1/ui-packs/import", {
        body: { source_path: src },
      });
      assert.equal(again.status, 200);
      assert.equal(uiPackImportResponseSchema.parse(again.json).replaced, true);

      const missing = await requestJson(b.base, "POST", "/api/v1/ui-packs/import", {
        body: { source_path: join(src, "does-not-exist") },
      });
      assert.equal(missing.status, 404);
      assert.equal(codeOf(missing.json), ERROR_CODES.UI_PACK_NOT_FOUND);

      const badJson = await requestRaw(b.base, "POST", "/api/v1/ui-packs/import", {
        body: "{bad json",
        contentType: "application/json",
      });
      assert.equal(badJson.status, 400);

      const unknown = await requestJson(b.base, "POST", "/api/v1/ui-packs/import", {
        body: { source_path: src, extra: 1 },
      });
      assert.equal(unknown.status, 400);

      const noCt = await requestRaw(b.base, "POST", "/api/v1/ui-packs/import", {
        body: JSON.stringify({ source_path: src }),
      });
      assert.equal(noCt.status, 400);
      assert.equal(codeOf(noCt.json), ERROR_CODES.UI_PACK_INVALID);
    } finally {
      await b.app.close();
    }
  });

  it("5. 激活/重载/删除流程与错误码", async () => {
    const b = await bootApp();
    try {
      const imported = uiPackImportResponseSchema.parse(
        (
          await requestRaw(b.base, "POST", "/api/v1/ui-packs/import", {
            body: buildZip(packSpecs()),
            contentType: "application/zip",
          })
        ).json,
      );
      const id = imported.pack.id;

      const act = await requestJson(b.base, "POST", `/api/v1/ui-packs/${id}/activate`);
      assert.equal(act.status, 200);
      const active = uiPackActivateResponseSchema.parse(act.json);
      assert.equal(active.active.id, id);
      assert.equal(active.active.entry_url, `/api/v1/ui-packs/${id}/files/index.html?gen=1`);
      assert.ok(active.active.manifest !== null);

      const reload = await requestJson(b.base, "POST", `/api/v1/ui-packs/${id}/reload`);
      assert.equal(reload.status, 200);
      const reloaded = uiPackReloadResponseSchema.parse(reload.json);
      assert.equal(reloaded.pack.generation, 2);

      const activeAfter = uiPackActiveResponseSchema.parse(
        (await requestJson(b.base, "GET", "/api/v1/ui-packs/active")).json,
      );
      assert.equal(activeAfter.active.id, id);
      assert.equal(activeAfter.active.generation, 2);
      assert.ok(activeAfter.active.entry_url.endsWith("?gen=2"));

      const del = await requestJson(b.base, "DELETE", `/api/v1/ui-packs/${id}`);
      assert.equal(del.status, 200);
      assert.deepEqual(uiPackDeleteResponseSchema.parse(del.json), {
        deleted: true,
        active_id: "nexus-default",
      });

      const missingAct = await requestJson(b.base, "POST", "/api/v1/ui-packs/nope/activate");
      assert.equal(missingAct.status, 404);
      assert.equal(codeOf(missingAct.json), ERROR_CODES.UI_PACK_NOT_FOUND);

      const delBuiltin = await requestJson(b.base, "DELETE", "/api/v1/ui-packs/nexus-default");
      assert.equal(delBuiltin.status, 400);
      assert.equal(codeOf(delBuiltin.json), ERROR_CODES.UI_PACK_INVALID);
    } finally {
      await b.app.close();
    }
  });

  it("6. 资源服务：免 token 读文件、响应头、MIME 与 404", async () => {
    const b = await bootApp();
    try {
      const imported = uiPackImportResponseSchema.parse(
        (
          await requestRaw(b.base, "POST", "/api/v1/ui-packs/import", {
            body: buildZip(packSpecs()),
            contentType: "application/zip",
          })
        ).json,
      );
      const id = imported.pack.id;
      const reload = await requestJson(b.base, "POST", `/api/v1/ui-packs/${id}/reload`);
      assert.equal(reload.status, 200);

      const html = await requestRaw(b.base, "GET", `/api/v1/ui-packs/${id}/files/index.html?gen=2`, {
        token: null,
      });
      assert.equal(html.status, 200);
      assert.match(html.headers.get("content-type") ?? "", /^text\/html/);
      assert.equal(html.headers.get("cache-control"), "no-store");
      assert.equal(html.headers.get("access-control-allow-origin"), "*");
      assert.equal(html.headers.get("x-content-type-options"), "nosniff");
      assert.equal(html.headers.get("cross-origin-resource-policy"), "cross-origin");
      assert.equal(html.text, INDEX_HTML);

      const js = await requestRaw(
        b.base,
        "GET",
        `/api/v1/ui-packs/${id}/files/assets/app.js?gen=2`,
        { token: null },
      );
      assert.equal(js.status, 200);
      assert.match(js.headers.get("content-type") ?? "", /^text\/javascript/);
      assert.equal(js.text, "console.log('demo');\n");

      const missing = await requestRaw(b.base, "GET", `/api/v1/ui-packs/${id}/files/nope.html`, {
        token: null,
      });
      assert.equal(missing.status, 404);
      assert.equal(codeOf(missing.json), ERROR_CODES.UI_PACK_NOT_FOUND);
    } finally {
      await b.app.close();
    }
  });

  it("7. 资源安全：编码目录穿越与内置包路径不泄露内容", async () => {
    const b = await bootApp();
    try {
      const imported = uiPackImportResponseSchema.parse(
        (
          await requestRaw(b.base, "POST", "/api/v1/ui-packs/import", {
            body: buildZip(packSpecs()),
            contentType: "application/zip",
          })
        ).json,
      );
      const id = imported.pack.id;

      const attack1 = await requestRaw(
        b.base,
        "GET",
        `/api/v1/ui-packs/${id}/files/..%2f..%2findex.json`,
        { token: null },
      );
      assert.ok(attack1.status === 404 || attack1.status === 400, `status=${attack1.status}`);
      assert.ok(!attack1.text.includes("active_id"));
      assert.ok(!attack1.text.includes('"packs"'));

      // 用原始 HTTP 路径发送 %2e%2e（fetch 会先做 URL 规范化）。
      const attack2 = await rawHttpGet(
        b.base,
        `/api/v1/ui-packs/${id}/files/%2e%2e/%2e%2e/index.json`,
      );
      assert.ok(attack2.status === 404 || attack2.status === 400, `status=${attack2.status}`);
      assert.ok(!attack2.text.includes("active_id"));
      assert.ok(!attack2.text.includes('"packs"'));

      const builtin = await requestRaw(
        b.base,
        "GET",
        "/api/v1/ui-packs/nexus-default/files/index.html",
        { token: null },
      );
      assert.equal(builtin.status, 404);
      assert.equal(codeOf(builtin.json), ERROR_CODES.UI_PACK_NOT_FOUND);
    } finally {
      await b.app.close();
    }
  });

  it("8. SDK 资源：免 token、JS MIME、CORS/no-store、包含 SDK 门面且与 :id 路由不冲突", async () => {
    const b = await bootApp();
    try {
      const sdk = await requestRaw(b.base, "GET", "/api/v1/ui-packs/_sdk/nexus-ui.js", {
        token: null,
      });
      assert.equal(sdk.status, 200);
      assert.match(sdk.headers.get("content-type") ?? "", /^text\/javascript/);
      assert.equal(sdk.headers.get("cache-control"), "no-store");
      assert.equal(sdk.headers.get("access-control-allow-origin"), "*");
      assert.equal(sdk.headers.get("x-content-type-options"), "nosniff");
      for (const marker of [
        "window.NexusUI",
        "nexus:hello",
        "markReady",
        "openManager",
        "storage",
        "events",
      ]) {
        assert.ok(sdk.text.includes(marker), `SDK 缺少 ${marker}`);
      }

      const list = await requestJson(b.base, "GET", "/api/v1/ui-packs");
      assert.equal(list.status, 200);
      assert.equal(uiPackListResponseSchema.parse(list.json).packs[0]?.id, "nexus-default");

      const post = await requestJson(b.base, "POST", "/api/v1/ui-packs/_sdk/reload", {
        token: null,
      });
      assert.equal(post.status, 401);
    } finally {
      await b.app.close();
    }
  });

  it("9. 无效导入：坏 ZIP/非法清单/协议错误/不支持的 Content-Type → 400 UI_PACK_INVALID；小 limits 超限 400", async () => {
    const b = await bootApp();
    try {
      const badZip = await requestRaw(b.base, "POST", "/api/v1/ui-packs/import", {
        body: Buffer.from("not-a-zip"),
        contentType: "application/zip",
      });
      assert.equal(badZip.status, 400);
      assert.equal(codeOf(badZip.json), ERROR_CODES.UI_PACK_INVALID);

      const badManifest = await requestRaw(b.base, "POST", "/api/v1/ui-packs/import", {
        body: buildZip([
          { name: "nexus-ui-pack.json", data: "{bad", method: 0 },
          { name: "index.html", data: INDEX_HTML, method: 0 },
        ]),
        contentType: "application/zip",
      });
      assert.equal(badManifest.status, 400);
      assert.equal(codeOf(badManifest.json), ERROR_CODES.UI_PACK_INVALID);

      const wrongProtocol = await requestRaw(b.base, "POST", "/api/v1/ui-packs/import", {
        body: buildZip(packSpecs({ manifest: { ui_protocol: 2 } })),
        contentType: "application/zip",
      });
      assert.equal(wrongProtocol.status, 400);
      assert.equal(codeOf(wrongProtocol.json), ERROR_CODES.UI_PACK_INVALID);

      const badJson = await requestRaw(b.base, "POST", "/api/v1/ui-packs/import", {
        body: "{oops",
        contentType: "application/json",
      });
      assert.equal(badJson.status, 400);

      const unsupported = await requestRaw(b.base, "POST", "/api/v1/ui-packs/import", {
        body: "x",
        contentType: "text/plain",
      });
      assert.equal(unsupported.status, 400);
      assert.equal(codeOf(unsupported.json), ERROR_CODES.UI_PACK_INVALID);
    } finally {
      await b.app.close();
    }

    const small = await bootApp({ uiPacks: { limits: { maxFileBytes: 10 } } });
    try {
      const tooBig = await requestRaw(small.base, "POST", "/api/v1/ui-packs/import", {
        body: buildZip(packSpecs()),
        contentType: "application/zip",
      });
      assert.equal(tooBig.status, 400);
      assert.equal(codeOf(tooBig.json), ERROR_CODES.UI_PACK_INVALID);
    } finally {
      await small.app.close();
    }
  });

  it("10. 持久化：关闭后同 dataDir 重启，active 与文件仍可用", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nexuscore-uipack-api-persist-"));
    roots.push(dir);
    let id = "";
    const first = await bootApp({ dir });
    try {
      const imported = uiPackImportResponseSchema.parse(
        (
          await requestRaw(first.base, "POST", "/api/v1/ui-packs/import", {
            body: buildZip(packSpecs()),
            contentType: "application/zip",
          })
        ).json,
      );
      id = imported.pack.id;
      const act = await requestJson(first.base, "POST", `/api/v1/ui-packs/${id}/activate`);
      assert.equal(act.status, 200);
    } finally {
      await first.app.close();
    }

    const second = await bootApp({ dir });
    try {
      const active = uiPackActiveResponseSchema.parse(
        (await requestJson(second.base, "GET", "/api/v1/ui-packs/active")).json,
      );
      assert.equal(active.active.id, id);
      assert.equal(active.active.generation, 1);
      const file = await requestRaw(
        second.base,
        "GET",
        `/api/v1/ui-packs/${id}/files/index.html?gen=1`,
        { token: null },
      );
      assert.equal(file.status, 200);
      assert.equal(file.text, INDEX_HTML);
    } finally {
      await second.app.close();
    }
  });

  it("11. 管理接口不被资源豁免误放行：无斜杠 files、未知包、非 GET 端点", async () => {
    const b = await bootApp();
    try {
      const filesNoSlash = await requestJson(
        b.base,
        "GET",
        "/api/v1/ui-packs/com.example.demo/files",
        { token: null },
      );
      assert.equal(filesNoSlash.status, 401);
      assert.equal(codeOf(filesNoSlash.json), ERROR_CODES.AUTH_UNAUTHORIZED);

      const filesQuery = await requestJson(
        b.base,
        "GET",
        "/api/v1/ui-packs/com.example.demo/files?x=1",
        { token: null },
      );
      assert.equal(filesQuery.status, 401);

      const unknownPackFile = await requestRaw(
        b.base,
        "GET",
        "/api/v1/ui-packs/nope/files/index.html",
        { token: null },
      );
      assert.equal(unknownPackFile.status, 404);
      assert.equal(codeOf(unknownPackFile.json), ERROR_CODES.UI_PACK_NOT_FOUND);

      const sdkExtra = await requestRaw(
        b.base,
        "GET",
        "/api/v1/ui-packs/_sdk/nexus-ui.js/extra",
        { token: null },
      );
      assert.equal(sdkExtra.status, 401);

      const postFile = await requestRaw(
        b.base,
        "POST",
        "/api/v1/ui-packs/nope/files/index.html",
        { body: "x", contentType: "text/plain", token: null },
      );
      assert.equal(postFile.status, 401);
    } finally {
      await b.app.close();
    }
  });

  it("12. 目录来源重载：修改文件后 POST reload 递增 generation、读取新内容；源消失 400 不改旧包", async () => {
    const b = await bootApp();
    try {
      const src = makeSourceDir("com.example.dirapp");
      const imported = uiPackImportResponseSchema.parse(
        (
          await requestJson(b.base, "POST", "/api/v1/ui-packs/import", {
            body: { source_path: src },
          })
        ).json,
      );
      const id = imported.pack.id;
      assert.equal(imported.pack.source, "directory");
      const act = await requestJson(b.base, "POST", `/api/v1/ui-packs/${id}/activate`);
      assert.equal(act.status, 200);

      writeFileSync(join(src, "index.html"), "<html>updated</html>", "utf8");
      const reload = await requestJson(b.base, "POST", `/api/v1/ui-packs/${id}/reload`);
      assert.equal(reload.status, 200);
      const parsed = uiPackReloadResponseSchema.parse(reload.json);
      assert.equal(parsed.pack.generation, 2);

      const active = uiPackActiveResponseSchema.parse(
        (await requestJson(b.base, "GET", "/api/v1/ui-packs/active")).json,
      );
      assert.equal(active.active.generation, 2);
      assert.equal(active.active.entry_url, `/api/v1/ui-packs/${id}/files/index.html?gen=2`);
      const file = await requestRaw(b.base, "GET", `/api/v1/ui-packs/${id}/files/index.html?gen=2`, {
        token: null,
      });
      assert.equal(file.status, 200);
      assert.equal(file.text, "<html>updated</html>");

      rmSync(src, { recursive: true, force: true });
      const failed = await requestJson(b.base, "POST", `/api/v1/ui-packs/${id}/reload`);
      assert.equal(failed.status, 400);
      assert.equal(codeOf(failed.json), ERROR_CODES.UI_PACK_INVALID);
      const still = await requestRaw(
        b.base,
        "GET",
        `/api/v1/ui-packs/${id}/files/index.html?gen=2`,
        { token: null },
      );
      assert.equal(still.status, 200);
      assert.equal(still.text, "<html>updated</html>");
    } finally {
      await b.app.close();
    }
  });

  it("13. 媒体文件单区间 Range：206/Content-Range/416/HEAD/If-Range/MIME/缓存一致性（免 token）", async () => {
    const b = await bootApp();
    try {
      const mp4Bytes = Buffer.concat([
        Buffer.from([0x00, 0x00, 0x00, 0x18]),
        Buffer.from("ftypmp420123456789abcdefGHIJKLMN", "ascii"),
      ]);
      const specs: ZipSpec[] = [
        ...packSpecs({ manifest: { id: "com.example.media" } }),
        { name: "media/boot.mp4", data: mp4Bytes, method: 0 },
        { name: "media/empty.bin", data: Buffer.alloc(0), method: 0 },
      ];
      const imported = uiPackImportResponseSchema.parse(
        (
          await requestRaw(b.base, "POST", "/api/v1/ui-packs/import", {
            body: buildZip(specs),
            contentType: "application/zip",
          })
        ).json,
      );
      const id = imported.pack.id;
      const mediaUrl = `${b.base}/api/v1/ui-packs/${id}/files/media/boot.mp4?gen=1`;
      const emptyUrl = `${b.base}/api/v1/ui-packs/${id}/files/media/empty.bin?gen=1`;

      // 完整 200：带 Accept-Ranges、强 ETag、Last-Modified 与一致缓存/MIME 头
      const full = await fetch(mediaUrl);
      assert.equal(full.status, 200);
      assert.equal(full.headers.get("content-type"), "video/mp4");
      assert.equal(full.headers.get("accept-ranges"), "bytes");
      assert.equal(full.headers.get("content-length"), String(mp4Bytes.length));
      assert.equal(full.headers.get("cache-control"), "no-store");
      const etag = full.headers.get("etag") ?? "";
      const lastMod = full.headers.get("last-modified") ?? "";
      assert.match(etag, /^"[0-9a-f]{16}"$/);
      assert.ok(lastMod.length > 0);
      assert.match(full.headers.get("access-control-expose-headers") ?? "", /Content-Range/);
      assert.deepEqual(Buffer.from(await full.arrayBuffer()), mp4Bytes);

      // HEAD（免 token，带 Range 也按 RFC 9110 §14.2 返回完整 200 元信息）
      const head = await fetch(mediaUrl, { method: "HEAD", headers: { range: "bytes=0-3" } });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("content-type"), "video/mp4");
      assert.equal(head.headers.get("accept-ranges"), "bytes");
      assert.equal(head.headers.get("content-length"), String(mp4Bytes.length));
      assert.equal(head.headers.get("etag"), etag);
      assert.equal((await head.arrayBuffer()).byteLength, 0);

      // 闭区间 bytes=4-11
      const part1 = await fetch(mediaUrl, { headers: { range: "bytes=4-11" } });
      assert.equal(part1.status, 206);
      assert.equal(part1.headers.get("content-type"), "video/mp4");
      assert.equal(part1.headers.get("accept-ranges"), "bytes");
      assert.equal(part1.headers.get("content-range"), `bytes 4-11/${mp4Bytes.length}`);
      assert.equal(part1.headers.get("content-length"), "8");
      assert.equal(part1.headers.get("etag"), etag);
      assert.equal(part1.headers.get("last-modified"), lastMod);
      assert.equal(part1.headers.get("cache-control"), "no-store");
      assert.deepEqual(Buffer.from(await part1.arrayBuffer()), mp4Bytes.subarray(4, 12));

      // 开放区间 bytes=20- 与越界末尾截断 bytes=20-9999
      const openEnd = await fetch(mediaUrl, { headers: { range: "bytes=20-" } });
      assert.equal(openEnd.status, 206);
      assert.equal(openEnd.headers.get("content-range"), `bytes 20-${mp4Bytes.length - 1}/${mp4Bytes.length}`);
      assert.deepEqual(Buffer.from(await openEnd.arrayBuffer()), mp4Bytes.subarray(20));

      const clamped = await fetch(mediaUrl, { headers: { range: "bytes=20-9999" } });
      assert.equal(clamped.status, 206);
      assert.equal(clamped.headers.get("content-range"), `bytes 20-${mp4Bytes.length - 1}/${mp4Bytes.length}`);
      assert.deepEqual(Buffer.from(await clamped.arrayBuffer()), mp4Bytes.subarray(20));

      // 后缀区间 bytes=-6
      const suffix = await fetch(mediaUrl, { headers: { range: "bytes=-6" } });
      assert.equal(suffix.status, 206);
      assert.equal(suffix.headers.get("content-range"), `bytes ${mp4Bytes.length - 6}-${mp4Bytes.length - 1}/${mp4Bytes.length}`);
      assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), mp4Bytes.subarray(mp4Bytes.length - 6));

      // 不可满足区间：越界、倒置、后缀为 0、空文件 → 416 + bytes */total
      for (const badRange of ["bytes=9999-", "bytes=10-4", "bytes=-0"]) {
        const res = await fetch(mediaUrl, { headers: { range: badRange } });
        assert.equal(res.status, 416, badRange);
        assert.equal(res.headers.get("content-range"), `bytes */${mp4Bytes.length}`);
        assert.equal(res.headers.get("accept-ranges"), "bytes");
        assert.equal(res.headers.get("etag"), etag);
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.equal((await res.arrayBuffer()).byteLength, 0);
      }
      const emptyRange = await fetch(emptyUrl, { headers: { range: "bytes=0-0" } });
      assert.equal(emptyRange.status, 416);
      assert.equal(emptyRange.headers.get("content-range"), "bytes */0");
      assert.equal((await emptyRange.arrayBuffer()).byteLength, 0);

      // 多区间 / 非 bytes 单位 / 畸形语法 → 忽略 Range，返回完整 200
      for (const ignoredRange of ["bytes=0-1, 4-5", "items=0-3", "bytes=abc-def", "bytes=-"]) {
        const res = await fetch(mediaUrl, { headers: { range: ignoredRange } });
        assert.equal(res.status, 200, ignoredRange);
        assert.equal(res.headers.get("content-length"), String(mp4Bytes.length));
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), mp4Bytes);
      }

      // If-Range 缓存一致性：强 ETag / Last-Modified 命中 → 206；弱 ETag / 不匹配 ETag → 200 整文件
      const hitEtag = await fetch(mediaUrl, { headers: { range: "bytes=0-3", "if-range": etag } });
      assert.equal(hitEtag.status, 206);
      assert.deepEqual(Buffer.from(await hitEtag.arrayBuffer()), mp4Bytes.subarray(0, 4));

      const hitDate = await fetch(mediaUrl, { headers: { range: "bytes=0-3", "if-range": lastMod } });
      assert.equal(hitDate.status, 206);
      assert.deepEqual(Buffer.from(await hitDate.arrayBuffer()), mp4Bytes.subarray(0, 4));

      const missEtag = await fetch(mediaUrl, { headers: { range: "bytes=0-3", "if-range": '"deadbeef00000000"' } });
      assert.equal(missEtag.status, 200);
      assert.deepEqual(Buffer.from(await missEtag.arrayBuffer()), mp4Bytes);

      const weakEtag = await fetch(mediaUrl, { headers: { range: "bytes=0-3", "if-range": `W/${etag}` } });
      assert.equal(weakEtag.status, 200);
      assert.deepEqual(Buffer.from(await weakEtag.arrayBuffer()), mp4Bytes);
    } finally {
      await b.app.close();
    }
  });
});
