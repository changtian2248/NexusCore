import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { after, describe, it } from "node:test";
import {
  BUILTIN_UI_PACK_ID,
  ERROR_CODES,
  UI_PACK_CAPABILITIES,
  uiPackActiveResponseSchema,
  uiPackDeleteResponseSchema,
  uiPackImportResponseSchema,
  uiPackListResponseSchema,
} from "@nexuscore/contracts";
import { HttpError } from "../src/errors.js";
import { NEXUS_UI_SDK_SOURCE } from "../src/ui-packs/sdk-source.js";
import { UiPackService } from "../src/ui-packs/service.js";
import { ZipError, extractZip } from "../src/ui-packs/zip.js";

// ── 测试辅助 ────────────────────────────────────────────────────────────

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

function tempDir(prefix = "nexuscore-uipack-svc-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function expectHttpError(fn: () => unknown, code: string, status?: number): HttpError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof HttpError, `应抛 HttpError，实际: ${String(error)}`);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return error;
  }
  assert.fail("预期抛错但没有抛出");
}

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
  externalAttrs?: number;
  flags?: number;
  declaredUncompressedSize?: number;
}

/** 最小 ZIP 生成器（不引依赖）：支持 stored(0) 与 deflate(8)，可定制 flags/method/externalAttrs。 */
function buildZip(specs: ZipSpec[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const spec of specs) {
    const nameBuf = Buffer.from(spec.name, "utf8");
    const raw = Buffer.isBuffer(spec.data) ? spec.data : Buffer.from(spec.data, "utf8");
    const method = spec.method ?? 0;
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const flags = (spec.flags ?? 0) | 0x0800;
    const crc = crc32(raw);
    const uncompressedSize = spec.declaredUncompressedSize ?? raw.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(uncompressedSize, 22);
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
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE((spec.externalAttrs ?? 0) >>> 0, 38);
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
    description: "测试包",
    author: "tester",
    entry: "index.html",
    ui_protocol: 1,
    ...overrides,
  };
}

function jsonBuffer(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), "utf8");
}

function packSpecs(
  options: {
    manifest?: Record<string, unknown>;
    extra?: ZipSpec[];
    indexContent?: string;
    prefix?: string;
  } = {},
): ZipSpec[] {
  const prefix = options.prefix ?? "";
  return [
    { name: `${prefix}nexus-ui-pack.json`, data: jsonBuffer(manifest(options.manifest)), method: 0 },
    { name: `${prefix}index.html`, data: options.indexContent ?? INDEX_HTML, method: 8 },
    { name: `${prefix}assets/app.js`, data: "console.log('demo');\n", method: 0 },
    { name: `${prefix}icon.svg`, data: '<svg xmlns="http://www.w3.org/2000/svg"></svg>', method: 8 },
    ...(options.extra ?? []),
  ];
}

// ── 测试主体 ────────────────────────────────────────────────────────────

describe("UiPackService", () => {
  it("1. 初始状态：内置包在列表首位且默认激活", () => {
    const svc = new UiPackService({ dataDir: tempDir() });
    const list = uiPackListResponseSchema.parse(svc.list());
    assert.equal(list.active_id, BUILTIN_UI_PACK_ID);
    assert.equal(list.packs.length, 1);
    const builtin = list.packs[0];
    assert.ok(builtin);
    assert.equal(builtin.id, "nexus-default");
    assert.equal(builtin.builtin, true);
    assert.equal(builtin.source, "builtin");
    assert.equal(builtin.name, "默认界面（内置）");
    assert.equal(builtin.entry, "index.html");
    assert.deepEqual(builtin.capabilities, [], "C4：内置界面不走桥，列全套不诚实");
    const active = uiPackActiveResponseSchema.parse(svc.getActive());
    assert.equal(active.active.id, "nexus-default");
    assert.equal(active.active.entry_url, "/index.html");
    assert.equal(active.active.manifest, null);
    assert.equal(svc.getPack("nexus-default")?.builtin, true);
    assert.equal(svc.getPack("nope"), undefined);
  });

  it("2. ZIP 导入（根清单，stored + deflate 混合）：校验视图、落盘与列表", () => {
    const dataDir = tempDir();
    const svc = new UiPackService({ dataDir, now: () => "2026-12-19T10:00:00.000Z" });
    const result = svc.importZip(buildZip(packSpecs()));
    const parsed = uiPackImportResponseSchema.parse(result);
    assert.equal(parsed.replaced, false);
    const pack = parsed.pack;
    assert.equal(pack.id, "com.example.demo");
    assert.equal(pack.name, "Demo Pack");
    assert.equal(pack.version, "1.0.0");
    assert.equal(pack.entry, "index.html");
    assert.equal(pack.source, "zip");
    assert.equal(pack.builtin, false);
    assert.equal(pack.generation, 1);
    assert.ok(pack.size_bytes > 0);
    assert.equal(pack.description, "测试包");
    assert.equal(pack.author, "tester");
    assert.equal(pack.icon, null);
    assert.equal(pack.start_path, null);
    assert.equal(pack.source_path, null);
    assert.deepEqual(pack.capabilities, [], "C4：清单没写能力就是零能力，不再默认全套");
    assert.equal(pack.capabilities_confirmed, true, "零能力导入即确认");
    assert.deepEqual(pack.boot, { timeout_ms: 15000, background: null });
    assert.equal(pack.installed_at, "2026-12-19T10:00:00.000Z");
    assert.equal(pack.updated_at, "2026-12-19T10:00:00.000Z");

    const packDir = join(dataDir, "ui-packs", "packs", pack.id, "1");
    assert.equal(readFileSync(join(packDir, "index.html"), "utf8"), INDEX_HTML);
    assert.equal(readFileSync(join(packDir, "assets", "app.js"), "utf8"), "console.log('demo');\n");
    assert.ok(existsSync(join(dataDir, "ui-packs", "index.json")));

    const packsRoot = join(dataDir, "ui-packs", "packs");
    assert.deepEqual(readdirSync(packsRoot).filter((name) => name.startsWith("_staging-")), []);

    const list = uiPackListResponseSchema.parse(svc.list());
    assert.equal(list.active_id, "nexus-default");
    assert.deepEqual(list.packs.map((item) => item.id), ["nexus-default", "com.example.demo"]);
    assert.equal(svc.getActive().active.id, "nexus-default");

    const html = svc.resolveFile(pack.id, "index.html");
    assert.ok(html);
    assert.equal(html.contentType, "text/html");
    assert.equal(readFileSync(html.filePath, "utf8"), INDEX_HTML);
    assert.equal(svc.resolveFile(pack.id, "assets/app.js")?.contentType, "text/javascript");
  });

  it("3. 同名 ZIP 覆盖：replaced=true、generation=2、旧目录清理、读到新内容", () => {
    const dataDir = tempDir();
    let tick = 0;
    const svc = new UiPackService({ dataDir, now: () => `2026-12-19T10:00:0${tick}.000Z` });
    const first = svc.importZip(buildZip(packSpecs({ indexContent: "<html>v1</html>" })));
    tick = 1;
    const second = svc.importZip(
      buildZip(packSpecs({ manifest: { version: "2.0.0" }, indexContent: "<html>v2</html>" })),
    );
    assert.equal(first.replaced, false);
    assert.equal(second.replaced, true);
    assert.equal(second.pack.generation, 2);
    assert.equal(second.pack.version, "2.0.0");
    assert.equal(second.pack.installed_at, "2026-12-19T10:00:00.000Z");
    assert.equal(second.pack.updated_at, "2026-12-19T10:00:01.000Z");

    const packRoot = join(dataDir, "ui-packs", "packs", "com.example.demo");
    assert.equal(existsSync(join(packRoot, "1")), false);
    assert.equal(existsSync(join(packRoot, "2", "index.html")), true);
    const resolved = svc.resolveFile("com.example.demo", "index.html");
    assert.ok(resolved);
    assert.equal(readFileSync(resolved.filePath, "utf8"), "<html>v2</html>");

    const list = svc.list();
    const matches = list.packs.filter((item) => item.id === "com.example.demo");
    assert.equal(matches.length, 1);
    assert.equal(matches[0]?.generation, 2);
  });

  it("4. 顶层单目录包装 ZIP：剥离前缀后导入，包装目录外有文件则拒绝", () => {
    const svc = new UiPackService({ dataDir: tempDir() });
    const result = svc.importZip(buildZip(packSpecs({ prefix: "my-pack/" })));
    assert.equal(result.replaced, false);
    assert.equal(result.pack.id, "com.example.demo");
    const resolved = svc.resolveFile("com.example.demo", "index.html");
    assert.ok(resolved);
    assert.equal(readFileSync(resolved.filePath, "utf8"), INDEX_HTML);
    assert.ok(svc.resolveFile("com.example.demo", "assets/app.js"));
    assert.equal(svc.resolveFile("com.example.demo", "my-pack/index.html"), null);

    const stray = buildZip([
      ...packSpecs({ prefix: "my-pack/" }),
      { name: "stray.txt", data: "oops", method: 0 },
    ]);
    expectHttpError(() => svc.importZip(stray), ERROR_CODES.UI_PACK_INVALID);
    const twoRoots = buildZip([
      ...packSpecs({ prefix: "a/" }),
      ...packSpecs({ prefix: "b/", manifest: { id: "com.example.other" } }),
    ]);
    expectHttpError(() => svc.importZip(twoRoots), ERROR_CODES.UI_PACK_INVALID);
  });

  it("5. ZIP 安全：随机字节/zip-slip/符号链接/加密/异构方法/ZIP64 全部拒绝", () => {
    const svc = new UiPackService({ dataDir: tempDir() });
    expectHttpError(() => svc.importZip(Buffer.from("not-a-zip")), ERROR_CODES.UI_PACK_INVALID);
    expectHttpError(() => svc.importZip(Buffer.alloc(0)), ERROR_CODES.UI_PACK_INVALID);

    const slip = buildZip([...packSpecs(), { name: "../evil.txt", data: "evil", method: 0 }]);
    const slipErr = expectHttpError(() => svc.importZip(slip), ERROR_CODES.UI_PACK_INVALID);
    assert.match(slipErr.message, /zip_path_unsafe/);
    expectHttpError(
      () => svc.importZip(buildZip([...packSpecs(), { name: "/abs.txt", data: "x", method: 0 }])),
      ERROR_CODES.UI_PACK_INVALID,
    );
    // Windows 工具（Explorer / Compress-Archive）生成的 ZIP 条目可能用 "\" 分隔：规范化为 "/" 后允许导入。
    const windowsZip = buildZip([
      ...packSpecs(),
      { name: "views\\dynamic.js", data: "export const ok = 1;", method: 0 },
    ]);
    const importedWin = svc.importZip(windowsZip);
    assert.equal(importedWin.pack.id, "com.example.demo");
    assert.ok(svc.resolveFile("com.example.demo", "views/dynamic.js"));
    // Windows 反斜杠同样不能绕过路径穿越校验。
    const winSlip = buildZip([...packSpecs(), { name: "..\\evil.txt", data: "evil", method: 0 }]);
    const winSlipErr = expectHttpError(() => svc.importZip(winSlip), ERROR_CODES.UI_PACK_INVALID);
    assert.match(winSlipErr.message, /zip_path_unsafe/);
    expectHttpError(
      () => svc.importZip(buildZip([...packSpecs(), { name: "a//b.txt", data: "x", method: 0 }])),
      ERROR_CODES.UI_PACK_INVALID,
    );

    const symlink = buildZip([
      ...packSpecs(),
      { name: "link.txt", data: "/etc/passwd", method: 0, externalAttrs: (0o120777 << 16) >>> 0 },
    ]);
    const symErr = expectHttpError(() => svc.importZip(symlink), ERROR_CODES.UI_PACK_INVALID);
    assert.match(symErr.message, /zip_symlink/);

    const encrypted = buildZip(packSpecs().map((spec) => ({ ...spec, flags: 0x0001 })));
    const encErr = expectHttpError(() => svc.importZip(encrypted), ERROR_CODES.UI_PACK_INVALID);
    assert.match(encErr.message, /zip_encrypted/);

    const badMethod = buildZip([
      { name: "nexus-ui-pack.json", data: jsonBuffer(manifest()), method: 99 },
    ]);
    const methodErr = expectHttpError(() => svc.importZip(badMethod), ERROR_CODES.UI_PACK_INVALID);
    assert.match(methodErr.message, /zip_unsupported_method/);

    const zip64 = Buffer.from(buildZip([]));
    zip64.writeUInt16LE(0xffff, zip64.length - 22 + 10);
    const zip64Err = expectHttpError(() => svc.importZip(zip64), ERROR_CODES.UI_PACK_INVALID);
    assert.match(zip64Err.message, /zip64_unsupported/);

    // 目录条目允许并跳过（不占文件配额）
    const withDir = buildZip([
      { name: "assets/", data: Buffer.alloc(0), method: 0, externalAttrs: (0o040755 << 16) >>> 0 },
      ...packSpecs(),
    ]);
    assert.equal(svc.importZip(withDir).pack.id, "com.example.demo");
  });

  it("6. 清单校验：缺失/非法 JSON/协议不匹配/入口缺失/可执行文件/保留 id 均拒绝且不写索引", () => {
    const dataDir = tempDir();
    const svc = new UiPackService({ dataDir });
    const cases: { label: string; zip: Buffer }[] = [
      { label: "缺清单", zip: buildZip([{ name: "index.html", data: INDEX_HTML, method: 8 }]) },
      {
        label: "清单非 JSON",
        zip: buildZip([
          { name: "nexus-ui-pack.json", data: "{bad json", method: 0 },
          { name: "index.html", data: INDEX_HTML, method: 0 },
        ]),
      },
      { label: "ui_protocol=2", zip: buildZip(packSpecs({ manifest: { ui_protocol: 2 } })) },
      { label: "未知字段", zip: buildZip(packSpecs({ manifest: { unexpected: true } })) },
      {
        label: "入口不存在",
        zip: buildZip([
          { name: "nexus-ui-pack.json", data: jsonBuffer(manifest()), method: 0 },
          { name: "other.html", data: "<html></html>", method: 0 },
        ]),
      },
      {
        label: "入口为空",
        zip: buildZip([
          { name: "nexus-ui-pack.json", data: jsonBuffer(manifest()), method: 0 },
          { name: "index.html", data: Buffer.alloc(0), method: 0 },
        ]),
      },
      {
        label: "可执行文件",
        zip: buildZip(packSpecs({ extra: [{ name: "tools/evil.EXE", data: "MZ", method: 0 }] })),
      },
      { label: "保留 id", zip: buildZip(packSpecs({ manifest: { id: "nexus-default" } })) },
      { label: "icon 不存在", zip: buildZip(packSpecs({ manifest: { icon: "missing.svg" } })) },
    ];
    for (const item of cases) {
      const err = expectHttpError(() => svc.importZip(item.zip), ERROR_CODES.UI_PACK_INVALID);
      assert.ok(err.message.length > 0, item.label);
    }
    const root = join(dataDir, "ui-packs");
    assert.equal(existsSync(join(root, "index.json")), false);
    assert.deepEqual(readdirSync(join(root, "packs")), []);
    assert.equal(svc.list().packs.length, 1);
  });

  it("7. 失败导入不改变已安装索引且不残留 staging", () => {
    const dataDir = tempDir();
    const svc = new UiPackService({ dataDir, now: () => "2026-12-19T11:00:00.000Z" });
    const ok = svc.importZip(buildZip(packSpecs()));
    const indexFile = join(dataDir, "ui-packs", "index.json");
    const before = readFileSync(indexFile, "utf8");
    expectHttpError(
      () => svc.importZip(buildZip(packSpecs({ manifest: { ui_protocol: 2 } }))),
      ERROR_CODES.UI_PACK_INVALID,
    );
    expectHttpError(() => svc.importZip(Buffer.from("garbage")), ERROR_CODES.UI_PACK_INVALID);
    assert.equal(readFileSync(indexFile, "utf8"), before);
    const packsRoot = join(dataDir, "ui-packs", "packs");
    assert.deepEqual(readdirSync(packsRoot).filter((name) => name.startsWith("_staging-")), []);
    assert.ok(svc.resolveFile(ok.pack.id, "index.html"));
  });

  it("8. 限制：条目数/单文件/总解压大小超限（含 deflate 炸弹防护）", () => {
    const base = tempDir();

    const svcEntries = new UiPackService({
      dataDir: join(base, "entries"),
      limits: { maxEntries: 2, maxFileBytes: 1024 * 1024, maxTotalBytes: 1024 * 1024 },
    });
    const eErr = expectHttpError(() => svcEntries.importZip(buildZip(packSpecs())), ERROR_CODES.UI_PACK_INVALID);
    assert.match(eErr.message, /条目数/);

    const svcFile = new UiPackService({
      dataDir: join(base, "file"),
      limits: { maxEntries: 100, maxFileBytes: 220, maxTotalBytes: 1024 * 1024 },
    });
    const fErr = expectHttpError(
      () =>
        svcFile.importZip(
          buildZip(packSpecs({ extra: [{ name: "big.txt", data: Buffer.alloc(400, 65), method: 0 }] })),
        ),
      ERROR_CODES.UI_PACK_INVALID,
    );
    assert.match(fErr.message, /单文件|大小|超过限制/);

    const svcTotal = new UiPackService({
      dataDir: join(base, "total"),
      limits: { maxEntries: 100, maxFileBytes: 4096, maxTotalBytes: 1000 },
    });
    const compressible = buildZip(
      packSpecs({ extra: [{ name: "repeat.txt", data: "A".repeat(2000), method: 8 }] }),
    );
    assert.ok(compressible.length < 1000, `ZIP 自身应小于 maxTotalBytes，实际 ${compressible.length}`);
    const tErr = expectHttpError(() => svcTotal.importZip(compressible), ERROR_CODES.UI_PACK_INVALID);
    assert.match(tErr.message, /总大小/);
  });

  it("9. 目录导入与重载：复制源文件、修改后 reload 递增 generation、源消失后旧包仍可用", () => {
    const dataDir = tempDir();
    const src = join(tempDir(), "my-ui");
    mkdirSync(join(src, "assets"), { recursive: true });
    writeFileSync(
      join(src, "nexus-ui-pack.json"),
      JSON.stringify(manifest({ id: "com.example.dir", name: "Dir Pack" })),
      "utf8",
    );
    writeFileSync(join(src, "index.html"), "<html>dir-v1</html>", "utf8");
    writeFileSync(join(src, "assets", "app.js"), "console.log(1);", "utf8");
    writeFileSync(join(src, ".DS_Store"), "junk", "utf8");

    let tick = 0;
    const svc = new UiPackService({ dataDir, now: () => `2026-12-19T12:00:0${tick}.000Z` });
    const imported = svc.importDirectory(src);
    assert.equal(imported.replaced, false);
    assert.equal(imported.pack.id, "com.example.dir");
    assert.equal(imported.pack.source, "directory");
    assert.equal(imported.pack.source_path, src);
    assert.equal(imported.pack.generation, 1);
    const r1 = svc.resolveFile("com.example.dir", "index.html");
    assert.ok(r1);
    assert.equal(readFileSync(r1.filePath, "utf8"), "<html>dir-v1</html>");
    assert.equal(svc.resolveFile("com.example.dir", ".DS_Store"), null);

    writeFileSync(join(src, "index.html"), "<html>dir-v2</html>", "utf8");
    tick = 1;
    const reloaded = svc.reload("com.example.dir");
    assert.equal(reloaded.pack.generation, 2);
    assert.equal(reloaded.pack.source, "directory");
    assert.equal(reloaded.pack.installed_at, "2026-12-19T12:00:00.000Z");
    const r2 = svc.resolveFile("com.example.dir", "index.html");
    assert.ok(r2);
    assert.equal(readFileSync(r2.filePath, "utf8"), "<html>dir-v2</html>");

    rmSync(src, { recursive: true, force: true });
    tick = 2;
    expectHttpError(() => svc.reload("com.example.dir"), ERROR_CODES.UI_PACK_INVALID, 400);
    assert.equal(svc.getPack("com.example.dir")?.generation, 2);
    const r3 = svc.resolveFile("com.example.dir", "index.html");
    assert.ok(r3);
    assert.equal(readFileSync(r3.filePath, "utf8"), "<html>dir-v2</html>");

    expectHttpError(() => svc.importDirectory(join(src, "nope")), ERROR_CODES.UI_PACK_NOT_FOUND, 404);
    const plainFile = join(tempDir(), "plain.txt");
    writeFileSync(plainFile, "x", "utf8");
    expectHttpError(() => svc.importDirectory(plainFile), ERROR_CODES.UI_PACK_INVALID, 400);
  });

  it("10. 目录导入拒绝符号链接（无权限创建链接时跳过）", () => {
    const src = join(tempDir(), "sym-src");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "nexus-ui-pack.json"),
      JSON.stringify(manifest({ id: "com.example.sym" })),
      "utf8",
    );
    writeFileSync(join(src, "index.html"), "<html>sym</html>", "utf8");
    let created = false;
    try {
      symlinkSync(join(src, "index.html"), join(src, "link.html"), "file");
      created = true;
    } catch {
      try {
        symlinkSync(src, join(src, "linkdir"), "junction");
        created = true;
      } catch {
        created = false;
      }
    }
    if (!created) return;
    const svc = new UiPackService({ dataDir: tempDir() });
    expectHttpError(() => svc.importDirectory(src), ERROR_CODES.UI_PACK_INVALID, 400);
  });

  it("11. 激活/列表：切换已安装包、entry_url 与 manifest；恢复内置；不存在 404", () => {
    const dataDir = tempDir();
    const svc = new UiPackService({ dataDir, now: () => "2026-12-19T13:00:00.000Z" });
    svc.importZip(buildZip(packSpecs()));
    const res = uiPackActiveResponseSchema.parse(svc.activate("com.example.demo"));
    assert.equal(res.active.id, "com.example.demo");
    assert.equal(res.active.builtin, false);
    assert.equal(res.active.entry_url, "/api/v1/ui-packs/com.example.demo/files/index.html?gen=1");
    assert.ok(res.active.manifest !== null);
    assert.equal(res.active.manifest?.id, "com.example.demo");
    assert.equal(res.active.source, "zip");

    const list = uiPackListResponseSchema.parse(svc.list());
    assert.equal(list.active_id, "com.example.demo");
    assert.equal(svc.getActive().active.id, "com.example.demo");

    const back = svc.activate("nexus-default");
    assert.equal(back.active.id, "nexus-default");
    assert.equal(back.active.entry_url, "/index.html");
    assert.equal(svc.list().active_id, "nexus-default");

    expectHttpError(() => svc.activate("nope"), ERROR_CODES.UI_PACK_NOT_FOUND, 404);
    assert.equal(svc.getActive().active.id, "nexus-default");
  });

  it("12. 重载 ZIP 源：generation 递增、updated_at 变化、entry_url gen 更新、文件仍可读；内置不可重载", () => {
    const dataDir = tempDir();
    let tick = 0;
    const svc = new UiPackService({ dataDir, now: () => `2026-12-19T14:00:0${tick}.000Z` });
    const imported = svc.importZip(buildZip(packSpecs()));
    svc.activate(imported.pack.id);

    tick = 1;
    const reloaded = svc.reload(imported.pack.id);
    assert.equal(reloaded.pack.generation, 2);
    assert.equal(reloaded.pack.updated_at, "2026-12-19T14:00:01.000Z");
    assert.equal(reloaded.pack.installed_at, "2026-12-19T14:00:00.000Z");
    const active = svc.getActive();
    assert.equal(active.active.generation, 2);
    assert.equal(active.active.entry_url, "/api/v1/ui-packs/com.example.demo/files/index.html?gen=2");
    // 文件目录不变，重载后仍能读取原文件
    const file = svc.resolveFile("com.example.demo", "index.html");
    assert.ok(file);
    assert.equal(readFileSync(file.filePath, "utf8"), INDEX_HTML);

    expectHttpError(() => svc.reload("nexus-default"), ERROR_CODES.UI_PACK_INVALID, 400);
    expectHttpError(() => svc.reload("nope"), ERROR_CODES.UI_PACK_NOT_FOUND, 404);
  });

  it("13. 删除：清理目录、删除当前激活回退内置；内置不可删、不存在 404", () => {
    const dataDir = tempDir();
    const svc = new UiPackService({ dataDir });
    const { pack } = svc.importZip(buildZip(packSpecs()));
    svc.activate(pack.id);
    const res = uiPackDeleteResponseSchema.parse(svc.remove(pack.id));
    assert.deepEqual(res, { deleted: true, active_id: "nexus-default" });
    assert.equal(existsSync(join(dataDir, "ui-packs", "packs", pack.id)), false);
    const list = uiPackListResponseSchema.parse(svc.list());
    assert.equal(list.packs.some((item) => item.id === pack.id), false);
    assert.equal(list.active_id, "nexus-default");

    expectHttpError(() => svc.remove("nexus-default"), ERROR_CODES.UI_PACK_INVALID, 400);
    expectHttpError(() => svc.remove("nope"), ERROR_CODES.UI_PACK_NOT_FOUND, 404);

    const p2 = svc.importZip(buildZip(packSpecs({ manifest: { id: "com.example.two" } }))).pack;
    svc.activate(p2.id);
    const p3 = svc.importZip(buildZip(packSpecs({ manifest: { id: "com.example.three" } }))).pack;
    const del3 = svc.remove(p3.id);
    assert.equal(del3.active_id, p2.id);
  });

  it("14. resolveFile：MIME 映射、目录穿越/非法路径/不存在/builtin 一律 null", () => {
    const svc = new UiPackService({ dataDir: tempDir() });
    const mimeSamples: [string, string][] = [
      ["a.html", "text/html"],
      ["a.htm", "text/html"],
      ["a.js", "text/javascript"],
      ["a.mjs", "text/javascript"],
      ["a.cjs", "text/javascript"],
      ["a.css", "text/css"],
      ["a.json", "application/json"],
      ["a.map", "application/json"],
      ["a.svg", "image/svg+xml"],
      ["a.png", "image/png"],
      ["a.jpg", "image/jpeg"],
      ["a.jpeg", "image/jpeg"],
      ["a.gif", "image/gif"],
      ["a.webp", "image/webp"],
      ["a.avif", "image/avif"],
      ["a.ico", "image/x-icon"],
      ["a.woff", "font/woff"],
      ["a.woff2", "font/woff2"],
      ["a.ttf", "font/ttf"],
      ["a.otf", "font/otf"],
      ["a.eot", "application/vnd.ms-fontobject"],
      ["a.wasm", "application/wasm"],
      ["a.txt", "text/plain"],
      ["a.md", "text/markdown"],
      ["a.xml", "application/xml"],
      ["a.webmanifest", "application/manifest+json"],
      ["a.mp3", "audio/mpeg"],
      ["a.mp4", "video/mp4"],
      ["a.webm", "video/webm"],
      ["a.ogg", "audio/ogg"],
      ["a.wav", "audio/wav"],
      ["a.glsl", "text/plain"],
      ["a.vert", "text/plain"],
      ["a.frag", "text/plain"],
      ["a.unknown", "application/octet-stream"],
    ];
    const extra: ZipSpec[] = mimeSamples.map(([name]) => ({
      name: `mime/${name}`,
      data: "x",
      method: 0,
    }));
    svc.importZip(buildZip([...packSpecs(), ...extra]));
    for (const [name, expected] of mimeSamples) {
      const res = svc.resolveFile("com.example.demo", `mime/${name}`);
      assert.ok(res, name);
      assert.equal(res.contentType, expected, name);
      assert.equal(res.size, 1, name);
    }
    const ok = svc.resolveFile("com.example.demo", "index.html");
    assert.ok(ok);
    assert.equal(ok.contentType, "text/html");

    const badPaths = [
      "../index.json",
      "..\\x",
      "/index.html",
      "/x",
      "a/../../b",
      "assets/../index.html",
      "assets//app.js",
      "./index.html",
      "index.html\0.png",
      "C:/Windows/win.ini",
      "C:index.html",
      "",
      "assets",
      "missing.html",
    ];
    for (const bad of badPaths) {
      assert.equal(svc.resolveFile("com.example.demo", bad), null, JSON.stringify(bad));
    }
    assert.equal(svc.resolveFile("nexus-default", "index.html"), null);
    assert.equal(svc.resolveFile("nope", "index.html"), null);
  });

  it("15. 持久化与 SDK：新实例恢复 packs/active（含 ZIP reload 后），sdkSource 包含关键 API", () => {
    const dataDir = tempDir();
    const svc = new UiPackService({ dataDir, now: () => "2026-12-19T15:00:00.000Z" });
    const imported = svc.importZip(buildZip(packSpecs()));
    svc.activate(imported.pack.id);
    svc.reload(imported.pack.id);

    const sdk = svc.sdkSource();
    assert.equal(sdk, NEXUS_UI_SDK_SOURCE);
    for (const marker of [
      "window.NexusUI",
      "NexusUIError",
      "nexus:hello",
      "markReady",
      "openManager",
      "storage",
      "events",
    ]) {
      assert.ok(sdk.includes(marker), `SDK 缺少 ${marker}`);
    }

    const svc2 = new UiPackService({ dataDir });
    const list = uiPackListResponseSchema.parse(svc2.list());
    assert.equal(list.active_id, "com.example.demo");
    assert.equal(list.packs.length, 2);
    const restored = list.packs.find((item) => item.id === "com.example.demo");
    assert.ok(restored);
    assert.equal(restored.generation, 2);
    assert.equal(restored.source, "zip");
    const active = svc2.getActive();
    assert.equal(active.active.id, "com.example.demo");
    assert.equal(active.active.generation, 2);
    assert.equal(active.active.manifest?.version, "1.0.0");
    assert.ok(active.active.entry_url.endsWith("?gen=2"));
    const file = svc2.resolveFile("com.example.demo", "index.html");
    assert.ok(file);
    assert.equal(readFileSync(file.filePath, "utf8"), INDEX_HTML);

    const custom = new UiPackService({ dataDir: tempDir(), sdkSource: "// custom sdk" });
    assert.equal(custom.sdkSource(), "// custom sdk");
  });

  it("16. 列表排序：内置在前，已安装按 updated_at DESC、id ASC", () => {
    let current = "2026-12-19T10:00:00.000Z";
    const svc = new UiPackService({ dataDir: tempDir(), now: () => current });
    current = "2026-12-19T10:00:02.000Z";
    svc.importZip(buildZip(packSpecs({ manifest: { id: "com.example.bbb" } })));
    current = "2026-12-19T10:00:01.000Z";
    svc.importZip(buildZip(packSpecs({ manifest: { id: "com.example.aaa" } })));
    svc.importZip(buildZip(packSpecs({ manifest: { id: "com.example.zzz" } })));
    const list = svc.list();
    assert.deepEqual(
      list.packs.map((item) => item.id),
      ["nexus-default", "com.example.bbb", "com.example.aaa", "com.example.zzz"],
    );
  });

  it("17. 索引损坏或结构非法时重置为空并保持可用", () => {
    const dataDir = tempDir();
    const root = join(dataDir, "ui-packs");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "index.json"), "{not-json", "utf8");
    const svc = new UiPackService({ dataDir });
    const list = svc.list();
    assert.equal(list.active_id, "nexus-default");
    assert.equal(list.packs.length, 1);
    assert.equal(svc.importZip(buildZip(packSpecs())).pack.id, "com.example.demo");

    writeFileSync(
      join(root, "index.json"),
      JSON.stringify({
        schema_version: 1,
        active_id: "bad",
        packs: [{ id: "bad", dir: "../../outside" }],
      }),
      "utf8",
    );
    const svc2 = new UiPackService({ dataDir });
    assert.equal(svc2.list().packs.length, 1);
    assert.equal(svc2.getActive().active.id, "nexus-default");
  });

  it("18. importFromEntries：忽略 .DS_Store/__MACOSX，拒绝空包/重复/危险路径/可执行扩展名", () => {
    const svc = new UiPackService({ dataDir: tempDir() });
    const res = svc.importFromEntries(
      [
        { name: "__MACOSX/._nexus-ui-pack.json", data: Buffer.from("junk") },
        {
          name: "nexus-ui-pack.json",
          data: jsonBuffer(manifest({ id: "com.example.entries" })),
        },
        { name: "index.html", data: Buffer.from(INDEX_HTML) },
        { name: ".DS_Store", data: Buffer.from("junk") },
      ],
      { source: "zip", sourcePath: null },
    );
    assert.equal(res.pack.id, "com.example.entries");
    assert.ok(res.pack.size_bytes > 0);

    expectHttpError(
      () => svc.importFromEntries([], { source: "zip", sourcePath: null }),
      ERROR_CODES.UI_PACK_INVALID,
    );
    expectHttpError(
      () =>
        svc.importFromEntries([{ name: "only/.DS_Store", data: Buffer.from("x") }], {
          source: "zip",
          sourcePath: null,
        }),
      ERROR_CODES.UI_PACK_INVALID,
    );
    expectHttpError(
      () =>
        svc.importFromEntries(
          [
            {
              name: "nexus-ui-pack.json",
              data: jsonBuffer(manifest({ id: "com.example.dup" })),
            },
            { name: "index.html", data: Buffer.from(INDEX_HTML) },
            { name: "index.html", data: Buffer.from(INDEX_HTML) },
          ],
          { source: "zip", sourcePath: null },
        ),
      ERROR_CODES.UI_PACK_INVALID,
    );

    for (const name of ["evil.EXE", "a.Ps1", "lib/x.So", "x/y.node", "run.bat"]) {
      expectHttpError(
        () =>
          svc.importFromEntries(
            [
              {
                name: "nexus-ui-pack.json",
                data: jsonBuffer(manifest({ id: "com.example.exe" })),
              },
              { name: "index.html", data: Buffer.from(INDEX_HTML) },
              { name, data: Buffer.from("bad") },
            ],
            { source: "zip", sourcePath: null },
          ),
        ERROR_CODES.UI_PACK_INVALID,
      );
    }
    for (const name of ["../x.txt", "/x.txt", "a\\b.txt", "a//b.txt", "a/./b.txt", "C:x.txt", "a\0b.txt"]) {
      expectHttpError(
        () =>
          svc.importFromEntries(
            [
              {
                name: "nexus-ui-pack.json",
                data: jsonBuffer(manifest({ id: "com.example.path" })),
              },
              { name: "index.html", data: Buffer.from(INDEX_HTML) },
              { name, data: Buffer.from("bad") },
            ],
            { source: "zip", sourcePath: null },
          ),
        ERROR_CODES.UI_PACK_INVALID,
      );
    }
  });
});

describe("extractZip", () => {
  it("解析 stored/deflate/UTF-8 名称并跳过目录条目", () => {
    const zip = buildZip([
      { name: "dir/", data: Buffer.alloc(0), method: 0, externalAttrs: (0o040755 << 16) >>> 0 },
      { name: "dir/中文.txt", data: Buffer.from("你好", "utf8"), method: 8 },
      { name: "stored.txt", data: Buffer.from("abc"), method: 0 },
    ]);
    const entries = extractZip(zip);
    assert.deepEqual(
      entries.map((entry) => entry.name),
      ["dir/中文.txt", "stored.txt"],
    );
    assert.equal(entries[0]?.data.toString("utf8"), "你好");
    assert.equal(entries[1]?.data.toString("utf8"), "abc");
  });

  it("ZipError 分类：大小不符/加密/方法/符号链接/ZIP64/解压上限", () => {
    const isZipError = (code: string) => (error: unknown) =>
      error instanceof ZipError && error.code === code;

    const mismatch = buildZip([
      { name: "a.txt", data: "hello", method: 0, declaredUncompressedSize: 99 },
    ]);
    assert.throws(() => extractZip(mismatch), isZipError("zip_size_mismatch"));

    const encrypted = buildZip([{ name: "a.txt", data: "x", flags: 0x1 }]);
    assert.throws(() => extractZip(encrypted), isZipError("zip_encrypted"));

    const badMethod = buildZip([{ name: "a.txt", data: "x", method: 12 }]);
    assert.throws(() => extractZip(badMethod), isZipError("zip_unsupported_method"));

    const link = buildZip([
      { name: "a.txt", data: "x", externalAttrs: (0o120777 << 16) >>> 0 },
    ]);
    assert.throws(() => extractZip(link), isZipError("zip_symlink"));

    const zip64 = Buffer.from(buildZip([]));
    zip64.writeUInt16LE(0xffff, zip64.length - 22 + 8);
    assert.throws(() => extractZip(zip64), isZipError("zip64_unsupported"));

    const bomb = buildZip([{ name: "big.txt", data: "A".repeat(5000), method: 8 }]);
    assert.throws(
      () => extractZip(bomb, { maxFileBytes: 100, maxTotalBytes: 100000 }),
      isZipError("zip_limit_file"),
    );

    // 伪造声明大小绕过预检：inflate 的 maxOutputLength 仍会拦截 zip bomb
    const lying = Buffer.from(bomb);
    const eocdPos = lying.length - 22;
    const cdOffset = lying.readUInt32LE(eocdPos + 16);
    lying.writeUInt32LE(50, cdOffset + 24);
    assert.throws(
      () => extractZip(lying, { maxFileBytes: 100, maxTotalBytes: 100000 }),
      isZipError("zip_limit_file"),
    );

    // 总解压大小限制（声明值与实际值都受限）
    const multi = buildZip([
      { name: "a.txt", data: "A".repeat(80), method: 0 },
      { name: "b.txt", data: "B".repeat(80), method: 0 },
    ]);
    assert.throws(
      () => extractZip(multi, { maxFileBytes: 100, maxTotalBytes: 150 }),
      isZipError("zip_limit_total"),
    );
  });
});

function pcmWave(length = 128): Buffer {
  const data = Buffer.alloc(length);
  data.write("RIFF");
  data.writeUInt32LE(length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(44100, 24);
  data.writeUInt32LE(88200, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(length - 44, 40);
  return data;
}

describe("UI 包 v2 音频与内置主题", () => {
  const audio = { volume: 0.5, assets: { click: "sounds/test.wav" }, bindings: { click: "click" } };
  const pack = { schema_version: 2, audio };
  const sound = { name: "sounds/test.wav", data: pcmWave() };
  it("实际 ZIP 导入、激活和重启后保留绑定与资源，索引仍为 v1", () => {
    const dataDir = tempDir();
    const svc = new UiPackService({ dataDir });
    const result = svc.importZip(buildZip(packSpecs({ manifest: pack, extra: [sound] })));
    assert.deepEqual(result.pack.audio, audio);
    const active = svc.activate(result.pack.id).active;
    assert.deepEqual(active.manifest, manifest(pack));
    assert.equal(svc.resolveFile(result.pack.id, sound.name)?.contentType, "audio/wav");
    assert.equal(JSON.parse(readFileSync(join(dataDir, "ui-packs", "index.json"), "utf8")).schema_version, 1);
    assert.deepEqual(new UiPackService({ dataDir }).getActive().active, active);
  });
  it("拒绝缺失、伪造、穿越、越界绑定和坏备用，已激活代不变", () => {
    const svc = new UiPackService({ dataDir: tempDir() });
    svc.importZip(buildZip(packSpecs({ manifest: pack, extra: [sound] })));
    const before = svc.activate("com.example.demo");
    for (const spec of [
      { manifest: pack },
      { manifest: pack, extra: [{ name: sound.name, data: "not a WAVE" }] },
      { manifest: { ...pack, audio: { ...audio, assets: { click: "../test.wav" } } } },
      { manifest: { ...pack, audio: { ...audio, bindings: { click: "missing" } } }, extra: [sound] },
      { manifest: { ...pack, audio: { ...audio, fallbacks: { click: "bad.ogg" } } }, extra: [sound, { name: "bad.ogg", data: "OggS" }] },
      { manifest: { ...pack, boot: { asset: "missing.mp4" } }, extra: [sound] },
    ]) {
      expectHttpError(() => svc.importZip(buildZip(packSpecs(spec))), ERROR_CODES.UI_PACK_INVALID, 400);
      assert.deepEqual(svc.getActive(), before);
    }
  });
  it("单文件 2 MiB 和总量 8 MiB 的边界，备用编码也计入", () => {
    const svc = new UiPackService({ dataDir: tempDir() });
    const limit = 2 * 1024 * 1024;
    const extra = Array.from({ length: 4 }, (_, i) => ({ name: i + ".wav", data: pcmWave(limit), method: 8 }));
    const assets = Object.fromEntries(extra.map((entry, i) => [i.toString(), entry.name]));
    const allowed = { ...pack, audio: { assets, bindings: { notify: "0" } } };
    assert.ok(svc.importZip(buildZip(packSpecs({ manifest: allowed, extra }))).pack.audio);
    const tooLarge = { ...pack, audio: { ...allowed.audio, fallbacks: { "0": sound.name } } };
    expectHttpError(() => svc.importZip(buildZip(packSpecs({ manifest: tooLarge, extra: [...extra, sound] }))), ERROR_CODES.UI_PACK_INVALID);
    expectHttpError(() => svc.importZip(buildZip(packSpecs({ manifest: pack, extra: [{ ...sound, data: pcmWave(limit + 2) }] }))), ERROR_CODES.UI_PACK_INVALID);
  });
  it("四个内置包不可删除、抢占或借名提权，主题可重载，既有恢复选择优先", () => {
    const dataDir = tempDir();
    const builtinRoot = tempDir();
    const ids = ["nexus-theme-ember", "nexus-theme-plain", "nexus-theme-abyss"];
    const theme = { tokens: { "--bg-app": "#000000", "--accent": "#ff8800", "--accent-end": "#ffcc00", "--text-primary": "#ffffff" } };
    for (const id of ids) {
      const dir = join(builtinRoot, id);
      mkdirSync(dir);
      writeFileSync(join(dir, "nexus-ui-pack.json"), jsonBuffer(manifest({ schema_version: 2, id, theme_role: "theme", theme })));
      writeFileSync(join(dir, "index.html"), INDEX_HTML);
    }
    const svc = new UiPackService({ dataDir, builtinRoot });
    assert.equal(svc.getActive().active.id, ids[0]);
    assert.equal(svc.list().packs.length, 4);
    for (const id of ["nexus-default", ...ids]) {
      assert.equal(svc.getPack(id)?.builtin, true);
      expectHttpError(() => svc.remove(id), ERROR_CODES.UI_PACK_INVALID, 400);
      expectHttpError(() => svc.importZip(buildZip(packSpecs({ manifest: { id } }))), ERROR_CODES.UI_PACK_INVALID);
    }
    for (const id of ids) {
      assert.deepEqual(svc.getPack(id)?.theme, theme);
      assert.equal(svc.activate(id).active.builtin, true);
      assert.equal(svc.reload(id).pack.generation, 2);
      assert.match(svc.getActive().active.entry_url, /index\.html\?gen=2$/);
      assert.equal(svc.resolveFile(id, "../index.html"), null);
      assert.equal(svc.resolveFile(id, "index.html")?.contentType, "text/html");
      assert.equal(new UiPackService({ dataDir, builtinRoot }).getActive().active.id, id);
    }
    svc.activate("nexus-default");
    assert.equal(new UiPackService({ dataDir, builtinRoot }).getActive().active.id, "nexus-default");
  });
});
