#!/usr/bin/env node
// 装完之后在新终端里 nexuscore 到底能不能用——这条脚本就是那个验收。
//
// 它故意只认 PATH 上的 `nexuscore`（Windows 上是 nexuscore.cmd），不接受
// 构建目录里的路径：在构建目录里跑通什么都证明不了，用户拿到的是安装包。
// HOME / USERPROFILE 换成一个干净的临时目录，NEXUSCORE_* 全部清掉，
// 所以它验的是「第一次装、服务端没起、数据目录不存在」那条真路径：
// version → --help（中英）→ 建 mock 会话（CLI 自己拉起服务端）→
// 发一条并等回复 → 停服务端。
//
// mock 是离线模拟执行器，这里验的是安装和 CLI 接线，不冒充真实执行器。
//
// 用法：node scripts/package/verify-cli-install.mjs
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "nexuscore-clean-home-"));
const env = { ...process.env, HOME: home, USERPROFILE: home };
for (const key of Object.keys(env)) if (key.startsWith("NEXUSCORE_")) delete env[key];

let failed = 0;
function run(label, args, { expect = 0, contains } = {}) {
  // shell:true 时 Node 不替参数加引号，「clean install」会被 cmd 拆成两个
  // 参数（2026-12-21 Windows 真装首跑就是这么红的，装和 PATH 本身都对）。
  const quoted = process.platform === "win32"
    ? args.map((arg) => (/[\s"]/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg))
    : args;
  const result = spawnSync("nexuscore", quoted, {
    env,
    encoding: "utf8",
    // Windows 的 nexuscore 是 .cmd，Node 不带 shell 找不到它。
    shell: process.platform === "win32",
    timeout: 120_000,
    cwd: home,
  });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const ok = result.status === expect && (contains === undefined || out.includes(contains));
  console.log(`${ok ? "PASS" : "FAIL"} ${label} (exit ${result.status})`);
  if (!ok) {
    failed += 1;
    console.log(out.slice(0, 2000));
    if (result.error) console.log(String(result.error));
  }
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // 人看的输出不是 JSON，正常。
  }
  return { ...result, json, out };
}

console.log(`clean home: ${home}`);
const version = run("nexuscore 在 PATH 上，version 能跑", ["version", "--json"], { contains: '"nexuscore"' });
// D19：装出来的包必须能报出自己是哪个 commit 打的。开发目录直跑是 null，
// 但这条脚本只验安装包，所以 null 在这里就是红。
if (typeof version.json?.build?.commit !== "string" || version.json.build.commit.length < 7) {
  failed += 1;
  console.log(`FAIL version 没报出构建 commit（build=${JSON.stringify(version.json?.build ?? null)}）`);
} else {
  console.log(`PASS 构建信息在包里：${version.json.build.version} @ ${version.json.build.commit.slice(0, 7)} dirty=${version.json.build.dirty} ${version.json.build.platform}`);
}
run("中文帮助", ["--lang", "zh-CN", "--help"], { contains: "桌面 UI 只是壳" });
run("English help", ["--lang", "en", "--help"], { contains: "The desktop UI is only a shell" });
run("服务端还没起时 status 退出 5", ["server", "status"], { expect: 5 });
let serverStarted = false;
try {
const created = run("建会话（CLI 自己拉起服务端）", ["session", "create", "--harness", "mock", "--title", "clean install", "--json"]);
serverStarted = true;
const sessionId = created.json?.session?.id;
if (!sessionId) {
  console.log("FAIL 没拿到会话 id，后面的真操作验不了");
  failed += 1;
} else {
  run("发一条并等回复", ["session", "send", sessionId, "--wait", "--json", "hello from a clean install"], { contains: '"status": "succeeded"' });
  run("会话在列表里", ["session", "list", "--json"], { contains: sessionId });
  run("账本有这一笔（模拟用量单独算）", ["budget", "ledger", "--json"], { contains: "simulated_tokens" });
  run("首次使用状态能读（干净数据目录是 first_run）", ["onboarding", "--json"], { contains: '"first_run": true' });
  const again = run("服务端开着时再 start，不开第二个", ["server", "start", "--json"], { contains: '"started_by_us": false' });
  if (again.json?.pid !== undefined) console.log(`     同一个 pid ${again.json.pid}，单实例没被绕过去`);
  run("停服务端", ["server", "stop", "--yes"]);
  serverStarted = false;
  run("停完 status 退出 5", ["server", "status"], { expect: 5 });
}
} finally {
  if (serverStarted) {
    try { spawnSync("nexuscore", ["server", "stop", "--yes"], { env, shell: process.platform === "win32", timeout: 15_000, cwd: home }); } catch { /* best-effort */ }
  }
  try { rmSync(home, { recursive: true, force: true }); } catch { /* best-effort */ }
}

if (failed > 0) {
  console.log(`\n${failed} 条红了。安装包里的 CLI 还不能算能用。`);
  process.exit(1);
}
console.log("\n干净环境全过：装完桌面，新终端里 nexuscore 直接能用。");
