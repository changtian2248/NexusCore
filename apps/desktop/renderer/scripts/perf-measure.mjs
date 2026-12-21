#!/usr/bin/env node
/**
 * D13 真测量：同一份造出来的数据集，量冷启动、打开长会话、DOM 规模、
 * 事件请求数和流式期间的帧间隔。数字和机器信息记在 docs/STAGE7_UI.md。
 *
 *   node apps/desktop/renderer/scripts/perf-measure.mjs [--root <仓库>] [--label after]
 *
 * --root 指向另一个 checkout（比如 dedfb1d 的 worktree）就能量改造前：
 * 服务端和数据集完全一样，只有 renderer 不同，这才是可比的对比。
 * 数据集：500 个会话、约 4 万条事件（其中一个会话 2000 轮 / 2 万条，
 * 带 Markdown 表格和工具卡）、40 个团队 × 8 个成员。直接写迁移后的
 * SQLite，绝不碰 ~/.nexuscore。mock 只证明渲染和取数，不证明真模型。
 * Vite 是 dev 服务器：先预热一次转换缓存再量，量的是应用冷启动不是编译。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { findBrowser, headlessBrowserArgs, killTree, processGroupOptions, spawnVite } from "./_e2e-helpers.mjs";

const HERE = fileURLToPath(new URL("../../../..", import.meta.url));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const ROOT = path.resolve(arg("--root", HERE));
const LABEL = arg("--label", "current");
const REPS = Number(arg("--reps", "3"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

function startBackend(dataDir, port) {
  return spawn(process.execPath, [path.join(HERE, "apps/server/dist/main.js")], {
    cwd: HERE,
    env: { ...process.env, NEXUSCORE_DATA_DIR: dataDir, NEXUSCORE_PORT: String(port) },
    stdio: ["ignore", "ignore", "pipe"], ...processGroupOptions(),
  });
}
async function waitBackend(port, dataDir) {
  for (let i = 0; i < 600; i += 1) {
    try {
      const rt = JSON.parse(fs.readFileSync(path.join(dataDir, "runtime/server.json"), "utf8"));
      if (!rt.token && rt.token_file) rt.token = fs.readFileSync(path.join(dataDir, "runtime", rt.token_file), "utf8").trim();
      const r = await fetch(`http://127.0.0.1:${port}/api/v1/health`, { headers: { Authorization: `Bearer ${rt.token}` } });
      if (r.ok) return rt;
    } catch { /* 还没起来 */ }
    await sleep(150);
  }
  throw new Error("后端没起来");
}

/** 造数据：形状照 eventStore 测试和 mock 的真事件写，文本带表格。 */
function seed(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, "nexuscore.db"));
  const T = (n) => new Date(Date.UTC(2026, 11, 1) + n * 90_000).toISOString();
  const session = db.prepare(`INSERT INTO sessions
    (id,title,harness,harness_locked,model,status,adapter_protocol_version,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const event = db.prepare("INSERT INTO events (session_id,turn_id,ts,type,data_json) VALUES (?,?,?,?,?)");
  const usage = { input_tokens: 4000, output_tokens: 600, cache_read_tokens: 2000,
    cache_write_tokens: 0, reasoning_tokens: 100, total_tokens: 4600, source: "provider", final: true };
  const body = (i) => `第 ${i} 轮的回答，先给结论再给表。\n\n| 项 | 值 | 备注 |\n|---|---:|---|\n| alpha | ${i} | 正常 |\n| beta | ${i * 2} | 看一眼 |\n\n- 要点一\n  - 子要点，带 \`code|pipe\`\n- 要点二，${"细节。".repeat(12)}`;
  let events = 0;
  const turn = (sid, i, clock) => {
    const tid = `${sid}-t${i}`;
    const rows = [
      [null, "user.message", { item_id: `${tid}-u`, text: `第 ${i} 个问题，帮我看看这块` }],
      [tid, "turn.started", { turn_id: tid, ordinal: i + 1, harness: "mock", model: "mock-fast", effort: null, permission_mode: null }],
      [tid, "item.reasoning.delta", { item_id: `${tid}:r`, delta: "想一想。".repeat(20) }],
      [tid, "item.tool_call", { item_id: `${tid}:tool`, call_id: `${tid}c`, tool: "read_file", input: { path: "src/x.ts" } }],
      [tid, "item.tool_result", { item_id: `${tid}:tool`, call_id: `${tid}c`, status: "ok", output: { lines: 120 }, error: null }],
      [tid, "item.text.delta", { item_id: `${tid}:x`, delta: body(i).slice(0, 160) }],
      [tid, "item.text.delta", { item_id: `${tid}:x`, delta: body(i).slice(160) }],
      [tid, "usage", { usage }],
      [tid, "turn.completed", { turn_id: tid, status: "succeeded", error: null }],
      [null, "session.updated", { session: null }],
    ];
    for (const [t, type, data] of rows) {
      if (type === "session.updated") continue; // 视图以快照为准，省得造假形状
      event.run(sid, t, T(clock), type, JSON.stringify(data));
      events += 1;
    }
  };
  db.exec("BEGIN");
  // 长会话排第二新：默认选中是别的会话，打开它才量得到「打开」这一步。
  session.run("long", "长会话两千轮", "mock", 1, "mock-fast", "idle", 1, T(0), T(999_999));
  for (let i = 0; i < 2000; i += 1) turn("long", i, i);
  session.run("newest", "最近的小会话", "mock", 1, "mock-fast", "idle", 1, T(0), T(1_000_000));
  turn("newest", 0, 5000);
  for (let s = 0; s < 498; s += 1) {
    session.run(`s${s}`, `普通会话 ${s}`, "mock", 1, "mock-fast", "idle", 1, T(0), T(900_000 - s));
    for (let i = 0; i < 5; i += 1) turn(`s${s}`, i, 6000 + s);
  }
  const team = db.prepare(`INSERT INTO teams (id,name,parent_session_id,status,lead_member_id,max_messages,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`);
  const member = db.prepare(`INSERT INTO team_members (id,team_id,name,role,harness_id,status,session_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  for (let t = 0; t < 40; t += 1) {
    team.run(`team${t}`, `团队 ${t}`, `s${t}`, "active", `team${t}-m0`, 500, T(0), T(800_000 - t));
    for (let m = 0; m < 8; m += 1) {
      member.run(`team${t}-m${m}`, `team${t}`, `成员${m}`, m === 0 ? "lead" : "worker",
        "mock", "idle", `s${(t * 8 + m) % 498}`, T(0), T(0));
    }
  }
  // 向导别弹：量的是应用，不是模态。
  try {
    db.prepare("INSERT OR REPLACE INTO app_kv (key,value,updated_at) VALUES (?,?,?)")
      .run("onboarding_dismissed", "true", T(0));
  } catch { /* 键名对不上也没关系，下面用 API 关 */ }
  db.exec("COMMIT");
  db.close();
  return events;
}

/* 最小 CDP：导航、evaluate、数事件请求。 */
class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.requests = []; }
  static async connect(port) {
    for (let i = 0; i < 100; i += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const page = list.find((t) => t.type === "page" && t.url === "about:blank") ?? list.find((t) => t.type === "page" && !t.url.startsWith("chrome"));
        if (page) {
          const ws = new WebSocket(page.webSocketDebuggerUrl);
          await new Promise((r, j) => { ws.addEventListener("open", r); ws.addEventListener("error", j); });
          const cdp = new Cdp(ws);
          ws.addEventListener("message", (e) => cdp.onMessage(JSON.parse(e.data)));
          return cdp;
        }
      } catch { /* 等浏览器 */ }
      await sleep(200);
    }
    throw new Error("CDP 没连上");
  }
  onMessage(m) {
    if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); }
    if (m.method === "Network.requestWillBeSent") this.requests.push(m.params.request.url);
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => {
      this.pending.set(id, r);
      // 页面主线程被回放占满时 evaluate 会一直挂着，超时当没好。
      setTimeout(() => { if (this.pending.delete(id)) r({ result: { result: { value: undefined } } }); }, 10_000);
    });
  }
  async eval(expression) {
    const m = await this.send("Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true });
    if (m.result?.exceptionDetails) throw new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 300));
    return m.result?.result?.value;
  }
  async waitFor(expression, timeout = 420_000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (await this.eval(`Boolean(${expression})`)) return Date.now() - start;
      const waited = Date.now() - start;
      if (waited - (this._logged ?? 0) > 30_000) {
        this._logged = waited;
        console.error(`  等了 ${Math.round(waited / 1000)}s，事件请求 ${this.requests.filter((u) => u.includes("/events")).length}，总请求 ${this.requests.length} ${this.requests.slice(-4).map((u) => u.slice(0, 80)).join(" | ")}`);
      }
      await sleep(50);
    }
    throw new Error(`等不到：${expression}`);
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexuscore-perf-"));
const children = [];
let profileDir = null;
try {
  const port = await freePort();
  let backend = startBackend(dataDir, port); children.push(backend);
  await waitBackend(port, dataDir);
  killTree(backend); await sleep(500);
  const eventCount = seed(dataDir);
  backend = startBackend(dataDir, port); children.push(backend);
  const runtime = await waitBackend(port, dataDir);
  const api = (p, init = {}) => fetch(`http://127.0.0.1:${port}${p}`, {
    ...init, headers: { Authorization: `Bearer ${runtime.token}`, "content-type": "application/json" } });
  await api("/api/v1/onboarding/dismiss", { method: "POST", body: "{}" }).catch(() => undefined);

  const vitePort = await freePort();
  const vite = spawnVite(ROOT, dataDir, vitePort); children.push(vite);
  let viteUp = false; let viteErr = "";
  vite.stderr?.on("data", (d) => { viteErr += d; });
  for (let i = 0; i < 600; i += 1) {
    if (vite.exitCode !== null) break;
    try { if ((await fetch(`http://127.0.0.1:${vitePort}/`)).ok) { viteUp = true; break; } } catch { /* 等 */ }
    await sleep(200);
  }
  if (!viteUp) throw new Error(`Vite 没起来（退出码 ${vite.exitCode}）：${viteErr.slice(-600)}`);
  const browser = findBrowser();
  if (!browser) throw new Error("没找到浏览器，设 NEXUSCORE_BROWSER");
  const cdpPort = await freePort();
  const profile = profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexuscore-perf-profile-"));
  children.push(spawn(browser, ["--headless=new", ...headlessBrowserArgs(), "--disable-gpu",
    "--no-first-run", "--window-size=1440,960", `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`, "--remote-allow-origins=*", "about:blank"],
    { stdio: "ignore", ...processGroupOptions() }));
  const cdp = await Cdp.connect(cdpPort);
  await cdp.send("Page.enable"); await cdp.send("Network.enable"); await cdp.send("Runtime.enable");
  if (await cdp.eval("1+1") !== 2) throw new Error("CDP evaluate 没通");
  const ready = `document.body && document.body.innerText.includes("本地服务 · 已连接")
    && !document.body.innerText.includes("正在读取会话")`;
  const load = async (hash = "") => {
    cdp.requests = [];
    const start = Date.now();
    const url = `http://127.0.0.1:${vitePort}/?n=${start}${hash}`;
    await cdp.send("Page.navigate", { url });
    await cdp.waitFor(ready);
    // 连接上还不算能用：等主区真有内容、两帧画完。
    await cdp.waitFor(`document.querySelector(".main-area")?.innerText.length > 40`);
    await cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
    return Date.now() - start;
  };

  console.error("预热…"); await load(); // 预热 Vite 转换，不计数
  console.error("预热完，量冷启动");
  const cold = []; const coldRequests = []; let coldDom = 0;
  for (let i = 0; i < REPS; i += 1) {
    cold.push(await load());
    coldRequests.push(cdp.requests.filter((u) => u.includes("/api/v1/events")).length);
    coldDom = await cdp.eval("document.getElementsByTagName('*').length");
  }

  // 打开长会话：从点侧栏到最后一轮画出来。
  console.error("冷启动", cold, "量长会话");
  const openTimes = []; let longDom = 0; let turnsInDom = 0; let openRequests = 0;
  for (let i = 0; i < REPS; i += 1) {
    await load("#sessions");
    cdp.requests = [];
    // 旧版主线程可能还忙着，evaluate 会超时返回 undefined；等到按钮真在再点。
    try {
      await cdp.waitFor(`[...document.querySelectorAll("button.session-item")]
        .some((e) => e.textContent.includes("长会话两千轮"))`, 240_000);
    } catch {
      console.error("侧栏诊断：", await cdp.eval(`JSON.stringify({
        items: document.querySelectorAll("button.session-item").length,
        first: [...document.querySelectorAll("button.session-item")].slice(0, 3).map((e) => e.textContent.slice(0, 80)),
        body: document.body.textContent.slice(0, 600) })`));
      throw new Error("侧栏里找不到长会话");
    }
    const start = Date.now();
    const clicked = await cdp.eval(`(() => {
      const el = [...document.querySelectorAll("button.session-item")]
        .find((e) => e.textContent && e.textContent.includes("长会话两千轮"));
      if (!el) return false; setTimeout(() => (el.closest("button") ?? el).click(), 0); return true; })()`); // 异步点：旧版同步渲染两千轮会把 evaluate 挂过超时
    if (!clicked) throw new Error("侧栏里找不到长会话");
    try {
      await cdp.waitFor(`document.body.textContent.includes("第 1999 轮的回答")`, 90_000);
    } catch (error) {
      console.error("页面现在长这样：", await cdp.eval(`document.querySelector('.main-area')?.innerText.slice(-1500)`));
      console.error("事件请求：", cdp.requests.filter((u) => u.includes("/events")).slice(0, 8));
      throw error;
    }
    await cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
    openTimes.push(Date.now() - start);
    openRequests = cdp.requests.filter((u) => u.includes("/api/v1/events")).length;
    longDom = await cdp.eval("document.getElementsByTagName('*').length");
    turnsInDom = await cdp.eval(`document.querySelectorAll("article.turn, .timeline-turn").length`);
  }

  // 流式帧间隔：长会话开着，发一轮 mock [slow]，量 rAF 间隔。
  await cdp.eval(`(() => { window.__frames = []; let last = performance.now();
    const tick = (now) => { window.__frames.push(now - last); last = now; requestAnimationFrame(tick); };
    requestAnimationFrame(tick); return true; })()`);
  const sent = await api("/api/v1/sessions/long/messages",
    { method: "POST", body: JSON.stringify({ text: "慢一点 [slow]" }) });
  await sleep(4000);
  await api("/api/v1/sessions/long/cancel", { method: "POST", body: "{}" }).catch(() => undefined);
  const frames = (await cdp.eval("window.__frames")).slice(5);
  const sorted = [...frames].sort((a, b) => a - b);
  const p = (q) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0);

  console.log(JSON.stringify({
    label: LABEL, root: ROOT,
    machine: { cpu: os.cpus()[0]?.model, cores: os.cpus().length,
      memory_gb: Math.round(os.totalmem() / 2 ** 30), platform: `${os.platform()} ${os.release()}`,
      node: process.version, browser: path.basename(browser) },
    dataset: { sessions: 500, events: eventCount, long_turns: 2000, teams: 40, members: 320 },
    reps: REPS,
    cold_start_ms: { runs: cold, median: median(cold) },
    cold_event_requests: coldRequests,
    cold_dom_nodes: coldDom,
    open_long_ms: { runs: openTimes, median: median(openTimes) },
    open_event_requests: openRequests,
    long_dom_nodes: longDom, turns_in_dom: turnsInDom,
    streaming: { send_status: sent.status, frames: frames.length,
      frame_ms_p50: p(0.5), frame_ms_p95: p(0.95), frame_ms_max: Math.round(Math.max(...frames)) },
  }, null, 2));
} finally {
  for (const child of children.reverse()) killTree(child);
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true });
}
