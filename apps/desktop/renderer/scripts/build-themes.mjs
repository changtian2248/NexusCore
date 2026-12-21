/** 每个主题独立成站。把 SDK、脚本和样式内联，避免不透明源的子资源请求需要桌面 cookie。 */
import { build } from "vite";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { UI_PACK_THEME_IDS, uiPackManifestSchema } from "@nexuscore/contracts";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2], "ui-packs");
const { NEXUS_UI_SDK_SOURCE } = await import(pathToFileURL(join(output, "sdk-source.js")).href);
const { UiPackService } = await import(pathToFileURL(join(output, "service.js")).href);
const packs = join(output, "themes");

for (const [name, id] of Object.entries(UI_PACK_THEME_IDS)) {
  const source = join(root, "src", "themes", name);
  const manifest = uiPackManifestSchema.parse(JSON.parse(readFileSync(join(source, "nexus-ui-pack.json"), "utf8")));
  if (manifest.id !== id) throw new Error(`Theme id mismatch: ${id}`);
  const result = await build({
    root, configFile: false, logLevel: "error", publicDir: false,
    build: {
      write: false, target: "es2022", minify: true,
      lib: { entry: join(source, "index.ts"), name: "NexusTheme", formats: ["iife"] },
    },
  });
  const chunks = (Array.isArray(result) ? result : [result]).flatMap((bundle) => bundle.output);
  const code = chunks.find((chunk) => chunk.type === "chunk" && chunk.isEntry)?.code;
  if (!code) throw new Error(`Empty theme: ${name}`);
  const styles = chunks.filter((chunk) => chunk.type === "asset" && chunk.fileName.endsWith(".css")).map((chunk) => chunk.source).join("\n");
  const dir = join(packs, id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const assets = join(source, "assets");
  if (existsSync(assets)) cpSync(assets, dir, { recursive: true });
  cpSync(join(root, "src/assets/nexus.png"), join(dir, "icon.png"));
  const html = `<!doctype html>
<html lang="en" data-skin="${name}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; img-src data:">
<title>${manifest.name}</title><style>html,body{margin:0;height:100%;overflow:hidden;background:var(--bg-app)}${styles}</style></head>
<body><script>${NEXUS_UI_SDK_SOURCE}\n${code.replace(/<\/script/gi, "<\\/script")}</script></body></html>`;
  writeFileSync(join(dir, manifest.entry), html);
  writeFileSync(join(dir, "nexus-ui-pack.json"), JSON.stringify(manifest, null, 2) + "\n");
}
// 安装包构建必须真的检查所有媒体。复用注册逻辑，临时索引不进安装目录。
const { mkdtempSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const dataDir = mkdtempSync(join(tmpdir(), "nexus-themes-"));
try {
  const svc = new UiPackService({ dataDir, builtinRoot: packs });
  for (const id of Object.values(UI_PACK_THEME_IDS)) {
    const pack = svc.getPack(id);
    if (!pack?.builtin) throw new Error(`Missing theme: ${id}`);
    console.log(`${id} · ${pack.size_bytes} B`);
  }
} finally { rmSync(dataDir, { recursive: true, force: true }); }
