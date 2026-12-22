#!/usr/bin/env node
/**
 * i18n 浏览器 smoke：真后端 + Vite + 无头 Chrome。
 *
 * 浏览器用 --accept-lang=en-US 起（模拟英文系统）：界面默认该是英文；
 * 然后在设置里真点「简体中文」，界面立刻变中文（不刷新）；
 * 刷新页面后还记得中文；最后切回跟随系统，又变英文。
 * 没跑真实模型，供应商/凭据一个都不碰。
 *
 * 用法：先 pnpm --filter @nexuscore/server build，再
 *   NEXUSCORE_BROWSER=<chrome> node apps/desktop/renderer/scripts/smoke-i18n.mjs
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser, killTree, processGroupOptions, spawnVite } from "./_e2e-helpers.mjs";

const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const check = (name, ok, detail = "") => { checks.push({ name, ok: !!ok }); console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${detail ? " — " + detail : ""}`); };
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });

class Cdp {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((r, j) => { this.ws.addEventListener("open", r); this.ws.addEventListener("error", j); });
    this.ws.addEventListener("message", (e) => {
      const m = JSON.parse(String(e.data)); const p = this.pending.get(m.id);
      if (p) { this.pending.delete(m.id); m.error ? p.j(new Error(JSON.stringify(m.error))) : p.r(m.result ?? {}); }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((r, j) => { this.pending.set(id, { r, j }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nxc-i18n-"));
const children = [];
async function run() {
try {
  const backendPort = await freePort(); const vitePort = await freePort(); const cdpPort = await freePort();
  const backend = spawn(process.execPath, [path.join(ROOT, "apps/server/dist/main.js")],
    { cwd: ROOT, env: { ...process.env, NEXUSCORE_DATA_DIR: dataDir, NEXUSCORE_PORT: String(backendPort) }, stdio: ["ignore", "pipe", "pipe"], ...processGroupOptions() });
  children.push(backend);
  const logs = []; backend.stdout.on("data", (c) => logs.push(String(c))); backend.stderr.on("data", (c) => logs.push(String(c)));
  let runtime = null;
  for (let i = 0; i < 160 && !runtime; i++) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dataDir, "runtime/server.json"), "utf8"));
      if (!r.token && r.token_file) r.token = fs.readFileSync(path.join(path.dirname(path.join(dataDir, "runtime/server.json")), r.token_file), "utf8").trim(); // C5：令牌单独放
      const res = await fetch(`http://127.0.0.1:${backendPort}/api/v1/health`, { headers: { Authorization: `Bearer ${r.token}` } });
      if (res.ok) runtime = r;
    } catch {}
    if (!runtime) await sleep(200);
  }
  if (!runtime) throw new Error("后端没起来：" + logs.join("").slice(-600));
  await fetch(`http://127.0.0.1:${backendPort}/api/v1/onboarding/dismiss`, { method: "POST", headers: { Authorization: `Bearer ${runtime.token}`, "content-type": "application/json" }, body: "{}" });

  const vite = spawnVite(ROOT, dataDir, vitePort); children.push(vite);
  const viteUrl = `http://127.0.0.1:${vitePort}`;
  for (let i = 0; i < 240; i++) { try { if ((await fetch(viteUrl + "/")).ok) break; } catch {} await sleep(250); }

  const browser = findBrowser();
  if (!browser) { console.log("SKIP：找不到 Chrome，设 NEXUSCORE_BROWSER"); return; }
  const base = process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [];
  const chrome = spawn(browser, ["--headless=new", ...base, "--lang=en-US", "--accept-lang=en-US,en", "--disable-gpu", "--no-first-run",
    "--window-size=1440,1000", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${path.join(dataDir, "chrome")}`, "--remote-allow-origins=*", "about:blank"],
    { stdio: "ignore", ...processGroupOptions() });
  children.push(chrome);
  let wsUrl = null;
  for (let i = 0; i < 100 && !wsUrl; i++) {
    try { const t = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json(); wsUrl = t.find((x) => x.type === "page")?.webSocketDebuggerUrl; } catch {}
    if (!wsUrl) await sleep(200);
  }
  const cdp = new Cdp(wsUrl); await cdp.connect();
  await cdp.send("Page.enable"); await cdp.send("Runtime.enable");
  const ev = async (expr) => {
    const r = await cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval");
    return r.result?.value;
  };
  const waitFor = async (expr, ms = 25000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await ev(expr).catch(() => false)) return true; await sleep(150); }
    return false;
  };
  const clickExact = (t) => ev(`(() => { const el=[...document.querySelectorAll('button')].find(e=>(e.textContent||'').replace(/\\s+/g,' ').trim()===${JSON.stringify(t)} && !e.disabled); if(!el) return false; el.scrollIntoView({block:'center'}); el.click(); return true; })()`);
  const clickIncludes = (t) => ev(`(() => { const el=[...document.querySelectorAll('button')].find(e=>(e.textContent||'').includes(${JSON.stringify(t)}) && !e.disabled); if(!el) return false; el.scrollIntoView({block:'center'}); el.click(); return true; })()`);

  await cdp.send("Page.navigate", { url: viteUrl + "/" });
  check("英文浏览器：应用起来且默认英文", await waitFor("document.body.innerText.includes('Sessions')"),
    await ev("navigator.language + ' / ' + document.documentElement.lang"));
  await sleep(1000);
  const enText = await ev("document.body.innerText");
  check("工作空间和新建会话是英文", enText.includes("Missions") && enText.includes("New session"));
  check("进设置", await clickIncludes("Settings"));
  check("设置工作区渲染", await waitFor("!!document.querySelector('[data-testid=m5-settings-workspace]')"));
  await sleep(600);
  let text = await ev("document.body.innerText");
  check("设置标签页英文", text.includes("Executor instances") && text.includes("Providers & credentials"), text.slice(0, 200).replace(/\n/g, " | "));
  // 深面板逐个真打开：第二刀收的就是这些，服务端文案（执行器描述、
  // 手动安装提示、备份预设、能力矩阵）也该跟着 Accept-Language 走。
  // 画像面板例外：种子画像是可编辑的用户数据，存进库时是中文，
  // 切换界面不会回头翻译已存的数据（docs/I18N.md 写明了）。
  const cjkLines = (t) => [...new Set(t.split("\n").map((x) => x.trim()).filter((x) => /[\u4e00-\u9fff]/.test(x)))];
  for (const tab of ["instances", "providers", "accounts", "executors", "slots", "profiles", "budget", "backup", "defaults", "about"]) {
    const clicked = await ev(`(() => { const el = document.getElementById('m5-tab-${tab}'); if (!el) return false; el.click(); return true; })()`);
    await sleep(1400);
    const panel = await ev("document.querySelector('.m5-tab-panel')?.innerText ?? ''");
    const leaks = cjkLines(panel);
    if (tab === "profiles") {
      check("设置面板 profiles 是英文外壳（种子画像是已存数据）", clicked && panel.length > 40 && !/模型画像|主观评分|擅长/.test(panel.replace(/未内置主观画像[^\n]*/g, "")),
        `已存数据里的中文 ${leaks.length} 行`);
    } else {
      check(`设置面板 ${tab} 没有中文泄漏`, clicked && panel.length > 20 && leaks.length === 0,
        leaks.slice(0, 4).join(" | ").slice(0, 260));
    }
  }
  // 服务端文案的实证：安装中心的执行器描述和手动提示来自服务端声明。
  await ev("document.getElementById('m5-tab-executors')?.click()");
  await sleep(1200);
  const executors = await ev("document.querySelector('.m5-tab-panel')?.innerText ?? ''");
  check("服务端下发的执行器文案是英文", /simulated|executor/i.test(executors) && !/[\u4e00-\u9fff]/.test(executors),
    executors.slice(0, 160).replace(/\n/g, " | "));

  check("点界面与 UI 包页", await clickIncludes("Interface & UI packs"));
  check("语言卡片在", await waitFor("document.body.innerText.includes('Match system')"));
  check("手动切简体中文", await clickExact("简体中文"));
  check("不刷新立刻变中文", await waitFor("document.body.innerText.includes('界面外观')", 5000));
  check("偏好记进 localStorage", (await ev("localStorage.getItem('nexuscore.locale')")) === "zh-CN");
  check("<html lang> 跟着变", (await ev("document.documentElement.lang")) === "zh-CN");

  await cdp.send("Page.reload");
  check("刷新后还记得中文（浏览器仍是 en-US）", await waitFor("document.body.innerText.includes('会话')"));
  await sleep(800);
  check("再进设置", await clickIncludes("设置"));
  await waitFor("!!document.querySelector('[data-testid=m5-settings-workspace]')");
  await sleep(400);
  await clickIncludes("界面与 UI 包");
  check("语言卡片中文在", await waitFor("document.body.innerText.includes('跟随系统')"));
  check("切回跟随系统", await clickExact("跟随系统"));
  check("跟随系统后变回英文", await waitFor("document.body.innerText.includes('Appearance')", 5000));

  // 记忆工作空间（第一刀最大的剩余文件）+ 接管页的服务端声明。
  check("进记忆工作空间", await clickIncludes("Memory"));
  await sleep(1800);
  let memory = await ev("document.body.innerText");
  check("记忆工作空间没有中文泄漏", cjkLines(memory).length === 0,
    cjkLines(memory).slice(0, 4).join(" | ").slice(0, 260));
  const takeoverClicked = await clickIncludes("Takeover");
  await sleep(1500);
  memory = await ev("document.body.innerText");
  check("接管页声明跟着语言走", !takeoverClicked || cjkLines(memory).length === 0,
    takeoverClicked ? cjkLines(memory).slice(0, 4).join(" | ").slice(0, 260) : "没找到接管入口");

  const failed = checks.filter((c) => !c.ok);
  console.log(`\ni18n smoke：${checks.length - failed.length}/${checks.length} PASS`);
  if (failed.length) process.exitCode = 1;
} finally {
  for (const c of children.reverse()) killTree(c);
  await sleep(300);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
}
}
await run();
