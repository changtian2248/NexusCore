#!/usr/bin/env node
// D17：跨平台 smoke 入口（pnpm smoke）。
//
// 先构建 server（smoke 起的是 apps/server/dist/main.js 真进程），再串行跑
// smoke.mjs 和 smoke-offline.mjs。CI 传脚本名只跑一条
// （node scripts/smoke-all.mjs smoke.mjs），这样两条各是一步、各带超时，
// 哪条在 Windows 上挂住状态页直接指名；本地不传还是两条都跑。两个脚本各拿一个空闲的 Vite 端口，
// 不和本地 dev 或并行任务抢 5173。没装浏览器时脚本内部的浏览器校验会
// 明确打印 SKIP——CI 的 Linux/Windows runner 都预装 Chrome，那里会真跑。
//
// interact*.mjs 不在这里：平台代码已共享，但还没在 Linux/CI 真跑过，
// 仍是手动脚本（docs/CI.md 有清单），不许当自动化覆盖计数。

import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function run(command, options = {}) {
  console.log(`\n$ ${command}`);
  const result = spawnSync(command, { shell: true, stdio: "inherit", cwd: ROOT, ...options });
  return result.status === 0;
}

if (!run("pnpm --filter @nexuscore/server build")) {
  console.error("[FAIL] server 构建没过，smoke 无从谈起");
  process.exit(1);
}

const ALL = ["smoke.mjs", "smoke-offline.mjs"];
const wanted = process.argv.slice(2).filter((arg) => arg !== "--");
for (const name of wanted) {
  if (!ALL.includes(name)) {
    console.error(`[FAIL] 不认识的 smoke 脚本「${name}」。有的是：${ALL.join("、")}，或不传跑全部。`);
    process.exit(2);
  }
}
let failed = false;
for (const script of wanted.length > 0 ? wanted : ALL) {
  const vitePort = await freePort();
  const entry = path.join(ROOT, "apps", "desktop", "renderer", "scripts", script);
  console.log(`\n===== ${script}（Vite 端口 ${vitePort}）`);
  const ok = await new Promise((resolve) => {
    const child = spawn(process.execPath, [entry], {
      cwd: ROOT,
      stdio: "inherit",
      env: { ...process.env, NEXUSCORE_VITE_PORT: String(vitePort) },
    });
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
  console.log(`${ok ? "[PASS]" : "[FAIL]"} ${script}`);
  if (!ok) failed = true;
}
process.exit(failed ? 1 : 0);
