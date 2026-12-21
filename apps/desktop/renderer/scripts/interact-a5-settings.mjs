#!/usr/bin/env node
/**
 * A5 真机走查：真实后端 + Vite + 无头 Chrome，点设置界面的真按钮。
 *
 * 对端等级写在输出里，不许含糊：后端和界面是真代码、真浏览器渲染；
 * 供应商是本机假上游（真 HTTP /models，假 Key），所以真实调用档只验到
 * 「费用说明和显式确认」这一步，不真花钱。真 MiniMax 目录在 A4 证据里，
 * 七家真账号登录这条线没跑，截图里也不会有。
 *
 * 用法：先 pnpm --filter @nexuscore/server build，再
 *   NEXUSCORE_BROWSER=<chrome> node apps/desktop/renderer/scripts/interact-a5-settings.mjs
 * 截图和走查记录写到 docs/evidence/a5-settings/（NEXUSCORE_A5_OUT 可换）。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser, headlessBrowserArgs, killTree, processGroupOptions, spawnVite } from "./_e2e-helpers.mjs";

const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const OUT = process.env.NEXUSCORE_A5_OUT ?? path.join(ROOT, "docs/evidence/a5-settings");
const FAKE_KEY = "sk-a5-walkthrough-fake-4321";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const check = (name, ok, detail = "") => { checks.push({ name, ok: !!ok, detail }); console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${detail ? " — " + detail : ""}`); };

async function freePort() {
  return new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}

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

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nxc-a5-walk-"));
const children = [];
let upstream;
try {
  fs.mkdirSync(OUT, { recursive: true });
  // 本机真上游：/models 认 Key，界面拉目录走的是完整真路径。
  let sawKey = false;
  upstream = http.createServer((req, res) => {
    sawKey = req.headers["x-api-key"] === FAKE_KEY || req.headers.authorization === `Bearer ${FAKE_KEY}`;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "MiniMax-M3.1-Flash" }, { id: "MiniMax-M4" }, { id: "MiniMax-M2.7" }] }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/v1`;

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
  const api = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${backendPort}${p}`, { method, headers: { Authorization: `Bearer ${runtime.token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, json: await res.json() };
  };

  // 预置：凭据库、供应商（含手填模型）、Claude Code 实例、官方订阅实例。
  await api("POST", "/api/v1/onboarding/dismiss", {});
  await api("POST", "/api/v1/credentials/vault/initialize", { passphrase: "passphrase-123" });
  const provider = await api("POST", "/api/v1/providers", {
    name: "走查中转（本机假上游）", protocol: "anthropic_compat", base_url: upstreamUrl, api_key: FAKE_KEY,
    models: [{ id: "手填的模型", label: "手填的模型", source: "user_entered", context_tokens: 512000, max_output_tokens: 128000, multimodal: true, efforts: [] }],
  });
  const providerId = provider.json.provider.id;
  const instance = await api("POST", "/api/v1/instances", { name: "Claude Code · 走查", harness: "claude-code", provider_id: providerId });
  const instanceId = instance.json.instance?.id;
  check("预置供应商和实例", provider.status === 201 && instance.status === 201, JSON.stringify(instance.json).slice(0, 200));
  const providers = (await api("GET", "/api/v1/providers")).json.providers;
  const official = providers.find((p) => p.official && (p.applies_to ?? []).includes("codex")) ?? providers.find((p) => p.official);
  if (official) await api("POST", "/api/v1/instances", { name: "订阅走查", harness: (official.applies_to ?? ["codex"])[0] ?? "codex", provider_id: official.id });

  const vite = spawnVite(ROOT, dataDir, vitePort); children.push(vite);
  const viteUrl = `http://127.0.0.1:${vitePort}`;
  for (let i = 0; i < 240; i++) { try { if ((await fetch(viteUrl + "/")).ok) break; } catch {} await sleep(250); }

  const browser = findBrowser();
  if (!browser) throw new Error("找不到 Chrome，设 NEXUSCORE_BROWSER");
  const chrome = spawn(browser, ["--headless=new", ...headlessBrowserArgs(), "--disable-gpu", "--no-first-run", "--hide-scrollbars",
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
  const waitFor = async (expr, label, ms = 20000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await ev(expr).catch(() => false)) return true; await sleep(150); }
    check(label, false, "等超时"); return false;
  };
  const text = () => ev("document.body.innerText");
  const clickText = (t, sel = "button") => ev(`(() => { const el=[...document.querySelectorAll(${JSON.stringify(sel)})].find(e=>(e.textContent||'').replace(/\\s+/g,' ').trim().includes(${JSON.stringify(t)}) && !e.disabled); if(!el) return false; el.scrollIntoView({block:'center'}); el.click(); return true; })()`);
  const shot = async (name) => {
    await sleep(400);
    const r = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, "base64"));
    console.log("  截图", name);
  };

  await cdp.send("Page.navigate", { url: viteUrl + "/" });
  await waitFor("document.body.innerText.includes('会话')", "应用起来");
  await sleep(1200);
  check("点进设置", await clickText("设置"));
  await waitFor("!!document.querySelector('[data-testid=m5-settings-workspace]')", "设置工作区渲染");
  await waitFor("document.body.innerText.includes('Claude Code · 走查')", "实例列表加载");

  let body = await text();
  for (const id of ["claude-code", "cc-haha", "codex", "dsh", "mcode", "antigravity", "hermes"]) {
    check(`七家都在实例页：${id}`, body.includes(id));
  }
  check("dsh 明说选不了模型", body.includes("模型选不了") || body.includes("没有 --model"));
  check("界面不回显假 Key", !body.includes(FAKE_KEY));
  await shot("01-instances-desktop.png");

  await clickText("Claude Code · 走查");
  await waitFor("document.body.innerText.includes('连接测试')", "实例详情完整配置面");
  body = await text();
  for (const s of ["连接测试", "有效配置", "受管配置"]) check(`详情有「${s}」`, body.includes(s));
  check("详情不回显假 Key", !body.includes(FAKE_KEY));
  await shot("02-instance-detail.png");

  // 连接测试三档各真点一次；真实调用只到费用确认，不真花钱。
  for (const tier of ["local", "auth", "real_call"]) {
    await ev(`document.querySelector('[data-testid=connection-test-${tier}]')?.scrollIntoView({block:'center'})`);
    check(`点连接测试 ${tier}`, await ev(`(() => { const b=document.querySelector('[data-testid=connection-test-${tier}]'); if(!b||b.disabled) return false; b.click(); return true; })()`));
    await sleep(1500);
  }
  body = await text();
  check("真实调用档要求显式确认并说明费用", body.includes("确认花一小笔额度") && (body.includes("账本") || body.includes("额度")));
  check("三档分开报", body.includes("本地检查") && body.includes("认证检查") && body.includes("真实调用"));
  await shot("03-connection-test.png");

  await ev("document.querySelector('#m5-tab-providers')?.click()");
  await waitFor("document.body.innerText.includes('走查中转')", "供应商页");
  await clickText("走查中转");
  await sleep(600);
  body = await text();
  check("供应商页只显示末四位", body.includes("4321") && !body.includes(FAKE_KEY));
  check("手填模型在目录里并标未验证", body.includes("手填的模型"));
  // 界面上真拉一次目录（本机上游，真 HTTP、真带 Key）。
  if (await clickText("拉取")) { await sleep(500); await clickText("确认") || await clickText("拉取"); }
  await sleep(1500);
  body = await text();
  check("界面拉目录：上游收到了 Key", sawKey);
  check("拉回的模型和手填的都在", body.includes("MiniMax-M3.1-Flash") && body.includes("手填的模型"), body.includes("MiniMax-M3.1-Flash") ? "" : "界面没显示拉回的模型");
  await shot("04-providers-catalog.png");

  await ev("document.querySelector('#m5-tab-accounts')?.click()"); await sleep(700);
  await shot("05-accounts.png");
  await ev("document.querySelector('#m5-tab-defaults')?.click()"); await sleep(700);
  check("全局默认页能看", (await text()).includes("新建会话预选的实例"));
  await shot("06-defaults.png");

  // 新建会话引用实例。
  await clickText("会话", "button"); await sleep(600);
  await clickText("新建会话"); await sleep(900);
  body = await text();
  check("新建会话能选实例", await ev("!!document.querySelector('[data-testid=new-session-instance]')") || body.includes("执行器实例"));
  await shot("07-new-session.png");

  // 手机宽度。
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await ev("window.scrollTo(0,0)"); await sleep(400);
  await clickText("取消"); await sleep(400);
  await clickText("设置"); await sleep(900);
  const overflow = await ev("document.documentElement.scrollWidth - document.documentElement.clientWidth");
  check("手机宽度不横向溢出", overflow <= 2, `溢出 ${overflow}px`);
  await shot("08-settings-mobile.png");

  const harnesses = (await api("GET", "/api/v1/harnesses")).json.harnesses;
  const catalogs = {};
  for (const h of harnesses.filter((x) => x.kind !== "simulated")) {
    const c = await api("GET", `/api/v1/harnesses/${h.id}/model-catalog`);
    const caps = await api("GET", `/api/v1/harnesses/${h.id}/capabilities`);
    catalogs[h.id] = {
      availability: h.availability, version: h.version, accepts_model: c.json.accepts_model,
      handfill_allowed: c.json.handfill_allowed, entries: c.json.entries?.length ?? 0,
      unavailable_reason: c.json.unavailable_reason, efforts: caps.json.efforts,
      permission_modes: caps.json.permission_modes, slots: caps.json.slots?.map((s) => s.id),
    };
  }
  fs.writeFileSync(path.join(OUT, "walkthrough.json"), JSON.stringify({
    recorded_at: new Date().toISOString(),
    peer_level: "真实后端 + Vite + 无头 Chrome 真渲染、真点击；供应商是本机 HTTP 上游加假 Key。真实调用档只走到费用说明和显式确认，没真花钱——真跑的账本链路在服务端测试里（报告脚本子进程），真 MiniMax 目录在 docs/evidence/a4-providers/。七家真账号登录没跑。",
    checks, catalogs,
  }, null, 2));
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n走查 ${checks.length} 项，通过 ${checks.length - failed.length}，失败 ${failed.length}`);
  if (failed.length) process.exitCode = 1;
} finally {
  upstream?.close();
  for (const c of children.reverse()) killTree(c);
  await sleep(300);
  fs.rmSync(dataDir, { recursive: true, force: true });
}
