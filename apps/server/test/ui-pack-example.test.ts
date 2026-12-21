import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import {
  UI_PACK_CAPABILITIES,
  uiPackManifestSchema,
  uiPackReloadResponseSchema,
  uiPackViewSchema,
} from "@nexuscore/contracts";
import { UiPackService } from "../src/ui-packs/service.js";

// 示例目录定位：pnpm --filter @nexuscore/server test 的 cwd 是 apps/server；
// 同时按编译产物位置（apps/server/dist-test/test → 仓库根）与会话根兜底，确保 pnpm -r test 也能找到。
const HERE = dirname(fileURLToPath(import.meta.url));
const EXAMPLE_CANDIDATES = [
  resolve(process.cwd(), "../../examples/ui-packs/hello-pack"),
  resolve(process.cwd(), "examples/ui-packs/hello-pack"),
  resolve(HERE, "../../../../examples/ui-packs/hello-pack"),
  resolve(HERE, "../../../examples/ui-packs/hello-pack"),
];
const EXAMPLE_DIR =
  EXAMPLE_CANDIDATES.find((dir) => existsSync(join(dir, "nexus-ui-pack.json"))) ??
  EXAMPLE_CANDIDATES[0]!;

const PACK_ID = "com.nexuscore.example.hello";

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

function makeService(): { svc: UiPackService; dataDir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), "nexuscore-uipack-example-"));
  roots.push(dataDir);
  let tick = 0;
  const svc = new UiPackService({
    dataDir,
    now: () => `2026-12-19T10:00:0${tick++}.000Z`,
  });
  return { svc, dataDir };
}

function assertExampleDir(): void {
  assert.ok(
    existsSync(join(EXAMPLE_DIR, "nexus-ui-pack.json")),
    `找不到示例包目录（已尝试 ${EXAMPLE_CANDIDATES.join("、")}）`,
  );
}

describe("官方示例 UI 包 hello-pack", () => {
  it("1. 目录导入示例：id/builtin/source/size_bytes 与 uiPackViewSchema", () => {
    assertExampleDir();
    const { svc } = makeService();
    const result = svc.importDirectory(EXAMPLE_DIR);
    assert.equal(result.replaced, false);

    const pack = uiPackViewSchema.parse(result.pack);
    assert.equal(pack.id, PACK_ID);
    assert.equal(pack.name, "Hello Pack");
    assert.equal(pack.version, "1.0.0");
    assert.equal(pack.builtin, false);
    assert.equal(pack.source, "directory");
    assert.equal(pack.source_path, resolve(EXAMPLE_DIR));
    assert.ok(pack.size_bytes > 0, "size_bytes 应大于 0");
    assert.equal(pack.entry, "index.html");
    assert.equal(pack.icon, "icon.svg");
    assert.equal(pack.ui_protocol, 1);
    assert.equal(pack.generation, 1);
    assert.equal(pack.start_path, "#/home");
    assert.equal(pack.author, "NexusCore");
    assert.ok(typeof pack.description === "string" && pack.description.length > 0);
    assert.deepEqual(pack.capabilities, ["read-sessions", "events", "storage"]);
    assert.equal(pack.capabilities_confirmed, false, "C4：导入不等于确认");
    assert.deepEqual(pack.boot, { timeout_ms: 10000, background: "#0b0f14" });

    const list = svc.list();
    assert.equal(list.active_id, "nexus-default");
    assert.ok(list.packs.some((item) => item.id === PACK_ID && item.source === "directory"));
  });

  it("2. 激活与文件校验：entry_url、MIME 类型、SDK 引用、无外链与目录穿越防护", () => {
    assertExampleDir();
    const { svc } = makeService();
    svc.importDirectory(EXAMPLE_DIR);
    assert.throws(() => svc.activate(PACK_ID), /还没经你确认|haven't confirmed/, "C4：未确认激活不了");
    svc.confirmCapabilities(PACK_ID, ["read-sessions", "events", "storage"]);
    const activated = svc.activate(PACK_ID);
    assert.equal(activated.active.id, PACK_ID);
    assert.equal(activated.active.builtin, false);
    assert.equal(activated.active.start_path, "#/home");
    assert.equal(
      activated.active.entry_url,
      `/api/v1/ui-packs/${PACK_ID}/files/index.html?gen=1`,
    );
    assert.equal(svc.getActive().active.entry_url, activated.active.entry_url);

    const index = svc.resolveFile(PACK_ID, "index.html");
    assert.ok(index, "index.html 应可解析");
    assert.equal(index.contentType, "text/html");
    assert.ok(index.size > 0);
    const indexHtml = readFileSync(index.filePath, "utf8");
    assert.ok(indexHtml.includes("/api/v1/ui-packs/_sdk/nexus-ui.js"));

    const expectedFiles: [string, string][] = [
      ["app.js", "text/javascript"],
      ["styles.css", "text/css"],
      ["icon.svg", "image/svg+xml"],
      ["views/dynamic.js", "text/javascript"],
      ["nexus-ui-pack.json", "application/json"],
    ];
    for (const [relPath, contentType] of expectedFiles) {
      const file = svc.resolveFile(PACK_ID, relPath);
      assert.ok(file, `${relPath} 应存在`);
      assert.equal(file.contentType, contentType, `${relPath} 的 Content-Type`);
      assert.ok(file.size > 0, `${relPath} 不应为空`);
    }

    const dynamicSource = readFileSync(
      svc.resolveFile(PACK_ID, "views/dynamic.js")!.filePath,
      "utf8",
    );
    assert.ok(dynamicSource.includes("动态加载的模块"));
    assert.ok(dynamicSource.includes("export function render"));

    // 包内文本资源不得引用外部链接或本机地址。
    for (const relPath of ["index.html", "app.js", "styles.css"]) {
      const text = readFileSync(svc.resolveFile(PACK_ID, relPath)!.filePath, "utf8");
      assert.ok(!/https?:\/\//i.test(text), `${relPath} 不应包含 http(s) 外链`);
      assert.ok(!text.includes("http://localhost"), `${relPath} 不应包含 http://localhost`);
      assert.ok(!text.includes("http://127.0.0.1"), `${relPath} 不应包含 http://127.0.0.1`);
    }
    // SVG 只允许标准 xmlns。
    const svg = readFileSync(svc.resolveFile(PACK_ID, "icon.svg")!.filePath, "utf8");
    assert.ok(svg.includes('xmlns="http://www.w3.org/2000/svg"'));
    assert.ok(!/https?:\/\//i.test(svg.replace('xmlns="http://www.w3.org/2000/svg"', "")));

    // 目录穿越与不存在的资源返回 null。
    assert.equal(svc.resolveFile(PACK_ID, "../nexus-ui-pack.json"), null);
    assert.equal(svc.resolveFile(PACK_ID, "views/../app.js"), null);
    assert.equal(svc.resolveFile(PACK_ID, "missing.js"), null);
  });

  it("3. 清单 schema 与文件规则：entry/icon 存在、无禁止扩展名、引用均为相对路径", () => {
    assertExampleDir();
    const manifestPath = join(EXAMPLE_DIR, "nexus-ui-pack.json");
    const raw: unknown = JSON.parse(readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, ""));
    const manifest = uiPackManifestSchema.parse(raw);

    assert.equal(manifest.schema_version, 1);
    assert.equal(manifest.id, PACK_ID);
    assert.equal(manifest.name, "Hello Pack");
    assert.equal(manifest.version, "1.0.0");
    assert.equal(manifest.author, "NexusCore");
    assert.equal(manifest.entry, "index.html");
    assert.equal(manifest.icon, "icon.svg");
    assert.equal(manifest.ui_protocol, 1);
    assert.equal(manifest.min_host_version, "0.1.0");
    assert.ok(typeof manifest.description === "string" && manifest.description.length > 0);
    assert.deepEqual(manifest.capabilities, ["read-sessions", "events", "storage"], "示例包只声明它真用的三项");
    assert.deepEqual(manifest.boot, { timeout_ms: 10000, background: "#0b0f14" });
    assert.equal(manifest.start_path, "#/home");

    assert.ok(existsSync(join(EXAMPLE_DIR, manifest.entry)), "entry 指向的文件应存在");
    const icon = manifest.icon ?? "";
    assert.ok(icon.length > 0 && existsSync(join(EXAMPLE_DIR, icon)), "icon 指向的文件应存在");

    const forbiddenExtensions = new Set([
      ".exe",
      ".dll",
      ".com",
      ".bat",
      ".cmd",
      ".ps1",
      ".psm1",
      ".sh",
      ".bash",
      ".zsh",
      ".vbs",
      ".jse",
      ".wsf",
      ".msi",
      ".scr",
      ".so",
      ".dylib",
      ".jar",
      ".node",
    ]);
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, item.name);
        const rel = relative(EXAMPLE_DIR, full).split(sep).join("/");
        assert.equal(item.isSymbolicLink(), false, `示例包不应包含符号链接: ${rel}`);
        if (item.isDirectory()) {
          walk(full);
          continue;
        }
        assert.ok(item.isFile(), `示例包只应包含普通文件: ${rel}`);
        files.push(rel);
      }
    };
    walk(EXAMPLE_DIR);
    assert.deepEqual(files.sort(), [
      "app.js",
      "icon.svg",
      "index.html",
      "nexus-ui-pack.json",
      "styles.css",
      "views/dynamic.js",
    ]);
    for (const rel of files) {
      assert.ok(
        !rel.startsWith("/") && !rel.includes("\\") && !rel.split("/").includes(".."),
        `文件路径必须是安全相对路径: ${rel}`,
      );
      assert.ok(
        !forbiddenExtensions.has(extname(rel).toLowerCase()),
        `示例包包含禁止的扩展名: ${rel}`,
      );
    }

    // index.html 中的资源引用只能是 ./ 相对路径、# 路由或宿主 /api/v1/ 绝对路径。
    const html = readFileSync(join(EXAMPLE_DIR, "index.html"), "utf8");
    for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      const ref = match[1] ?? "";
      assert.ok(
        ref.startsWith("./") || ref.startsWith("#") || ref.startsWith("/api/v1/"),
        `index.html 资源路径不符合相对路径约定: ${ref}`,
      );
    }
  });

  it("4. 目录来源热重载：reload 成功且 generation 变为 2", () => {
    assertExampleDir();
    const { svc, dataDir } = makeService();
    svc.importDirectory(EXAMPLE_DIR);
    svc.confirmCapabilities(PACK_ID, ["read-sessions", "events", "storage"]);
    svc.activate(PACK_ID);

    const reloaded = uiPackReloadResponseSchema.parse(svc.reload(PACK_ID));
    assert.equal(reloaded.pack.id, PACK_ID);
    assert.equal(reloaded.pack.generation, 2);
    assert.equal(reloaded.pack.source, "directory");
    assert.equal(reloaded.pack.source_path, resolve(EXAMPLE_DIR));
    assert.equal(reloaded.pack.builtin, false);

    const active = svc.getActive().active;
    assert.equal(active.id, PACK_ID);
    assert.equal(active.generation, 2);
    assert.equal(
      active.entry_url,
      `/api/v1/ui-packs/${PACK_ID}/files/index.html?gen=2`,
    );

    const index = svc.resolveFile(PACK_ID, "index.html");
    assert.ok(index, "重载后 index.html 仍应可读");
    assert.equal(index.contentType, "text/html");
    assert.ok(readFileSync(index.filePath, "utf8").includes("/api/v1/ui-packs/_sdk/nexus-ui.js"));
    assert.ok(svc.resolveFile(PACK_ID, "views/dynamic.js"));

    const packRoot = join(dataDir, "ui-packs", "packs", PACK_ID);
    assert.equal(existsSync(join(packRoot, "1")), false);
    assert.equal(existsSync(join(packRoot, "2", "index.html")), true);
  });
});
