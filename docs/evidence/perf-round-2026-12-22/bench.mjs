#!/usr/bin/env node
/**
 * NexusCore 全方面性能基线与复测脚本（2026-12-22）。
 *
 * 覆盖六项口径（改前 baseline.json 与改后 after.json 完全同口径）：
 *   1. server  —— 冷启动到 listening 与 /api/v1/health 200 的耗时（3 次取中位）、空闲 CPU%/RSS/PeakRSS
 *   2. cli     —— version --json / --help / server status 冷启动耗时（5 次取中位）
 *   3. db      —— 2,000 会话 + 10,000 收据：SQL 计划、直连查询 avg/p95、真实 HTTP 列表/账本接口延迟
 *   4. bundle  —— renderer/dist、server/dist、contracts/dist、gateway、模拟安装包 runtime 体积拆分
 *   5. theme:plain | theme:abyss | theme:ember —— taskset -c 0,1 + hardwareConcurrency=2 双核口径，
 *                 真无头 Chromium 测 renderMode、rAF FPS/帧间隔、DOM style 变更率、进程树 CPU% 与 RSS
 *
 * 用法：
 *   node docs/evidence/perf-round-2026-12-22/bench.mjs --section <name> --out <baseline.json|after.json>
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..", "..");
const CHROME = process.env.NEXUSCORE_CHROME || "/opt/meta-chromium/chrome";
const CLK_TCK = 100;

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const section = arg("section", "");
const outFile = resolve(HERE, arg("out", "baseline.json"));
if (!section) {
  console.error("Usage: bench.mjs --section <server|cli|db|bundle|theme:plain|theme:abyss|theme:ember> --out <file>");
  process.exit(2);
}

function loadOut() {
  if (!existsSync(outFile)) return { recorded_at: new Date().toISOString(), host: {}, sections: {} };
  return JSON.parse(readFileSync(outFile, "utf8"));
}

function saveOut(key, value) {
  const data = loadOut();
  data.updated_at = new Date().toISOString();
  data.host = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpus: Number(spawnSync("nproc", { encoding: "utf8" }).stdout.trim() || 0),
    commit: spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO, encoding: "utf8" }).stdout.trim(),
  };
  data.sections[key] = value;
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function p95(values) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
}

function round(n, d = 2) {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function procStat(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = raw.lastIndexOf(")");
    const fields = raw.slice(closeParen + 2).split(" ");
    return { utime: Number(fields[11]), stime: Number(fields[12]) };
  } catch {
    return null;
  }
}

function procRssKb(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/status`, "utf8");
    const rss = /^VmRSS:\s+(\d+)/m.exec(raw);
    const hwm = /^VmHWM:\s+(\d+)/m.exec(raw);
    return { rssKb: rss ? Number(rss[1]) : 0, hwmKb: hwm ? Number(hwm[1]) : 0 };
  } catch {
    return { rssKb: 0, hwmKb: 0 };
  }
}

function descendantPids(rootPid) {
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const cur = queue.shift();
    try {
      const children = readFileSync(`/proc/${cur}/task/${cur}/children`, "utf8").trim().split(/\s+/).filter(Boolean);
      for (const c of children) {
        const n = Number(c);
        if (n && !seen.has(n)) {
          seen.add(n);
          queue.push(n);
        }
      }
    } catch {
      // process may exit during walk
    }
  }
  return [...seen];
}

function sampleTreeCpu(rootPid) {
  const pids = descendantPids(rootPid);
  let ticks = 0;
  let rssKb = 0;
  for (const p of pids) {
    const st = procStat(p);
    if (st) ticks += st.utime + st.stime;
    rssKb += procRssKb(p).rssKb;
  }
  return { pids: pids.length, ticks, rssKb };
}

async function startServer(dataDir) {
  const entry = join(REPO, "apps/server/dist/main.js");
  const t0 = performance.now();
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, NEXUSCORE_DATA_DIR: dataDir, NEXUSCORE_PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let listeningMs = 0;
  let url = "";
  let stderr = "";
  await new Promise((resolveReady, rejectReady) => {
    let buf = "";
    const timer = setTimeout(() => rejectReady(new Error(`Server start timeout. stderr=${stderr}`)), 15_000);
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.stdout.on("data", (d) => {
      buf += d.toString();
      const m = /nexuscore server listening on (http:\/\/[^\s]+)/.exec(buf);
      if (m && !listeningMs) {
        listeningMs = performance.now() - t0;
        url = m[1];
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (!listeningMs) rejectReady(new Error(`Server exited ${code}: ${stderr}`));
    });
  });
  const runtimeJson = JSON.parse(readFileSync(join(dataDir, "runtime/server.json"), "utf8"));
  let token = runtimeJson.token ?? "";
  if (!token && runtimeJson.token_file) {
    token = readFileSync(join(dataDir, "runtime", runtimeJson.token_file), "utf8").trim();
  }
  const res = await fetch(`${url}/api/v1/health`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error(`health returned ${res.status}`);
  const healthMs = performance.now() - t0;
  return { child, url, token, listeningMs, healthMs };
}

async function stopChild(child, group = false) {
  if (!child || child.exitCode !== null) return;
  const sig = (s) => {
    try { process.kill(group ? -child.pid : child.pid, s); } catch {}
  };
  sig("SIGTERM");
  await Promise.race([
    new Promise((r) => child.once("exit", r)),
    sleep(1500).then(() => sig("SIGKILL")),
  ]);
}

async function benchServer() {
  const runs = [];
  let idleSample = null;
  for (let i = 0; i < 3; i += 1) {
    const dir = mkdtempSync(join(tmpdir(), "nxc-perf-srv-"));
    let srv;
    try {
      srv = await startServer(dir);
      const entry = { listening_ms: round(srv.listeningMs), health_ms: round(srv.healthMs) };
      if (i === 2) {
        await sleep(800);
        const s0 = procStat(srv.child.pid);
        const w0 = performance.now();
        await sleep(2500);
        const s1 = procStat(srv.child.pid);
        const wallS = (performance.now() - w0) / 1000;
        const mem = procRssKb(srv.child.pid);
        const cpuPct = s0 && s1 ? ((s1.utime + s1.stime - s0.utime - s0.stime) / CLK_TCK / wallS) * 100 : null;
        idleSample = {
          sample_seconds: round(wallS),
          idle_cpu_pct_single_core: cpuPct !== null ? round(cpuPct, 3) : null,
          rss_mb: round(mem.rssKb / 1024),
          peak_rss_mb: round(mem.hwmKb / 1024),
        };
      }
      runs.push(entry);
    } finally {
      await stopChild(srv?.child);
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const result = {
    runs,
    median_listening_ms: round(median(runs.map((r) => r.listening_ms))),
    median_health_ms: round(median(runs.map((r) => r.health_ms))),
    idle: idleSample,
  };
  saveOut("server", result);
  console.log(JSON.stringify(result, null, 2));
}

function benchCli() {
  const entry = join(REPO, "apps/server/dist/cli/main.js");
  const dir = mkdtempSync(join(tmpdir(), "nxc-perf-cli-"));
  try {
    const cases = [
      { id: "version_json", args: ["version", "--json"], expect: 0 },
      { id: "help", args: ["--help"], expect: 0 },
      { id: "server_status_stopped", args: ["server", "status"], expect: 5 },
    ];
    const out = {};
    for (const c of cases) {
      const times = [];
      for (let i = 0; i < 5; i += 1) {
        const t0 = performance.now();
        const r = spawnSync(process.execPath, [entry, ...c.args], {
          env: { ...process.env, NEXUSCORE_DATA_DIR: dir },
          encoding: "utf8",
        });
        const ms = performance.now() - t0;
        if (r.status !== c.expect) {
          throw new Error(`CLI ${c.id} exited ${r.status} (expected ${c.expect}): ${r.stderr}`);
        }
        times.push(round(ms));
      }
      out[c.id] = { runs_ms: times, median_ms: round(median(times)), min_ms: Math.min(...times), max_ms: Math.max(...times) };
    }
    saveOut("cli", out);
    console.log(JSON.stringify(out, null, 2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function seedDb(dbPath) {
  const { Store } = await import(pathToFileURL(join(REPO, "apps/server/dist/db.js")).href);
  const { insertReceipt } = await import(pathToFileURL(join(REPO, "apps/server/dist/budget/ledger.js")).href);
  const store = new Store(dbPath);
  const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
  store.db.exec("BEGIN");
  try {
    const insertSession = store.db.prepare(
      `INSERT INTO sessions (id, title, harness, harness_locked, workspace_path, status, adapter_protocol_version, kind, mission_id, project_id, archived_at, created_at, updated_at)
       VALUES (?, ?, ?, 0, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
    );
    const insertEvent = store.db.prepare(
      `INSERT INTO events (session_id, seq, type, data_json, ts) VALUES (?, ?, ?, ?, ?)`,
    );
    const insertMission = store.db.prepare(
      `INSERT OR IGNORE INTO missions (id, owner_id, title, status, current_version, contract_json, created_at, updated_at) VALUES (?, 'owner', ?, 'ready', 1, '{}', ?, ?)`,
    );
    const insertProject = store.db.prepare(
      `INSERT OR IGNORE INTO projects (id, name, path, is_git, acceptance_commands_json, created_at, updated_at) VALUES (?, ?, '/tmp', 0, '[]', ?, ?)`,
    );
    for (let m = 0; m < 20; m += 1) {
      const ts = new Date(baseMs).toISOString();
      insertMission.run(`mission-${m}`, `Mission ${m}`, ts, ts);
    }
    for (let p = 0; p < 10; p += 1) {
      const ts = new Date(baseMs).toISOString();
      insertProject.run(`proj-${p}`, `Project ${p}`, ts, ts);
    }
    for (let i = 0; i < 2000; i += 1) {
      const id = `sess-${String(i).padStart(5, "0")}`;
      const ts = new Date(baseMs + ((i * 7919) % 2_000_000) * 1000).toISOString();
      const kind = i % 5 === 0 ? "mission_internal" : "user_chat";
      const missionId = kind === "mission_internal" ? `mission-${i % 20}` : null;
      const archived = i % 17 === 0 ? ts : null;
      insertSession.run(id, `Session ${i}`, "mock", "/tmp", "idle", kind, missionId, `proj-${i % 10}`, archived, ts, ts);
      // 3 events per session to reflect realistic lastSeqForSession lookup
      for (let seq = 1; seq <= 3; seq += 1) {
        insertEvent.run(id, i * 3 + seq, "message", "{}", ts);
      }
    }
    const insertPool = store.db.prepare(
      `INSERT OR IGNORE INTO usage_receipt_pools (receipt_id, pool_id, window_kind, window_start, window_end)
       VALUES (?, ?, 'daily', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z')`,
    );
    const entries = ["interactive", "team_task", "mission_planning", "background_memory"];
    const statuses = ["settled", "settled", "settled", "settled", "reserved", "released"];
    const sources = ["provider", "simulated", "estimate", "unknown"];
    const bigSnap = JSON.stringify({ model: "mock", padding: "x".repeat(400) });
    for (let i = 0; i < 10_000; i += 1) {
      const id = `rcpt-${String(i).padStart(6, "0")}`;
      const ts = new Date(baseMs + ((i * 4999) % 2_000_000) * 1000).toISOString();
      const status = statuses[i % statuses.length];
      const settled = status === "settled" ? 100 + (i % 900) : null;
      insertReceipt(store, {
        id,
        entry: entries[i % entries.length],
        lane: "interactive",
        status,
        session_id: `sess-${String(i % 2000).padStart(5, "0")}`,
        turn_id: null,
        team_id: `team-${i % 15}`,
        member_id: null,
        task_id: null,
        attempt_id: null,
        mission_id: `mission-${i % 20}`,
        mission_period_id: null,
        agent_id: null,
        cycle_id: null,
        memory_job_id: null,
        memory_scope_id: null,
        actor_kind: i % 3 === 0 ? "user_session" : "team_member",
        harness: "mock",
        harness_slot: null,
        harness_profile: null,
        model_requested: "mock-1",
        model_actual: "mock-1",
        instance_id: null,
        provider_id: null,
        config_snapshot_json: bigSnap,
        reserved_tokens: 200,
        settled_tokens: settled,
        input_tokens: settled ? Math.floor(settled * 0.6) : null,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: settled ? Math.floor(settled * 0.4) : null,
        reasoning_tokens: 0,
        total_tokens: settled,
        total_source: "provider",
        usage_source: sources[i % sources.length],
        partial: 0,
        cost_micros: settled ? settled * 2 : null,
        cost_currency: "USD",
        pricing_version: "test",
        tool_calls: 1,
        outcome: status === "settled" ? "ok" : null,
        denial_json: null,
        diagnostics_json: null,
        created_at: ts,
        updated_at: ts,
        settled_at: status === "settled" ? ts : null,
      });
      insertPool.run(id, `pool-${i % 5}`);
    }
    store.db.exec("COMMIT");
  } catch (err) {
    store.db.exec("ROLLBACK");
    throw err;
  }
  store.close();
}

function timeIt(fn, iters = 20) {
  fn(); // warmup
  const times = [];
  for (let i = 0; i < iters; i += 1) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  return { avg_ms: round(times.reduce((a, b) => a + b, 0) / times.length, 3), p95_ms: round(p95(times), 3), max_ms: round(Math.max(...times), 3) };
}

async function benchDb() {
  const dir = mkdtempSync(join(tmpdir(), "nxc-perf-db-"));
  let srv;
  try {
    await seedDb(dir);
    const { Store } = await import(pathToFileURL(join(REPO, "apps/server/dist/db.js")).href);
    const { listReceipts, usageInScope } = await import(pathToFileURL(join(REPO, "apps/server/dist/budget/ledger.js")).href);
    const { ledgerSummary, receiptView } = await import(pathToFileURL(join(REPO, "apps/server/dist/budget/views.js")).href);
    const store = new Store(dir);
    const explain = (sql, ...params) =>
      store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((r) => r.detail);

    const plans = {
      sessions_user_chat: explain("SELECT * FROM sessions WHERE kind = 'user_chat' ORDER BY updated_at DESC, id DESC"),
      sessions_all: explain("SELECT * FROM sessions ORDER BY updated_at DESC, id DESC"),
      sessions_by_mission: explain("SELECT * FROM sessions WHERE mission_id = ? ORDER BY updated_at DESC, id DESC", "mission-5"),
      receipts_recent: explain("SELECT * FROM usage_receipts ORDER BY created_at DESC, id DESC LIMIT ?", 100),
      receipts_status: explain("SELECT * FROM usage_receipts WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?", "settled", 100),
      receipts_session: explain("SELECT * FROM usage_receipts WHERE session_id = ? ORDER BY created_at DESC, id DESC LIMIT ?", "sess-00010", 100),
      receipts_mission: explain("SELECT * FROM usage_receipts WHERE mission_id = ? ORDER BY created_at DESC, id DESC LIMIT ?", "mission-5", 100),
    };

    const sqlBench = {
      sessions_user_chat: timeIt(() => store.listSessions(), 20),
      sessions_all: timeIt(() => store.listAllSessions(), 20),
      sessions_by_mission: timeIt(() => store.listMissionSessions("mission-5"), 20),
      receipts_recent_100: timeIt(() => listReceipts(store, { limit: 100 }), 20),
      receipts_status_100: timeIt(() => listReceipts(store, { status: "settled", limit: 100 }), 20),
      receipts_session_100: timeIt(() => listReceipts(store, { sessionId: "sess-00010", limit: 100 }), 20),
      receipts_mission_100: timeIt(() => listReceipts(store, { missionId: "mission-5", limit: 100 }), 20),
      receipts_view_100: timeIt(() => listReceipts(store, { limit: 100 }).map((r) => receiptView(store, r)), 10),
      usage_in_scope_mission: timeIt(() => usageInScope(store, { missionId: "mission-5" }), 20),
      ledger_summary: timeIt(() => ledgerSummary(store), 10),
    };
    const dbBytes = walkDir(dir).filter((f) => f.path.includes(".sqlite") || f.path.includes(".db")).reduce((a, f) => a + f.size, 0);
    store.close();

    // Live HTTP endpoint timing against seeded DB
    srv = await startServer(dir);
    const headers = { Authorization: `Bearer ${srv.token}` };
    const httpTime = async (path, iters = 10) => {
      const warmup = await fetch(`${srv.url}${path}`, { headers });
      if (!warmup.ok) throw new Error(`${path} -> ${warmup.status}`);
      await warmup.text();
      const times = [];
      let bytes = 0;
      for (let i = 0; i < iters; i += 1) {
        const t0 = performance.now();
        const r = await fetch(`${srv.url}${path}`, { headers });
        const body = await r.text();
        times.push(performance.now() - t0);
        bytes = body.length;
      }
      return { avg_ms: round(times.reduce((a, b) => a + b, 0) / times.length, 3), p95_ms: round(p95(times), 3), payload_bytes: bytes };
    };
    const httpBench = {
      sessions_list: await httpTime("/api/v1/sessions", 10),
      sessions_all: await httpTime("/api/v1/sessions?include_mission=1", 10),
      budget_ledger: await httpTime("/api/v1/budget/ledger", 10),
      budget_receipts_100: await httpTime("/api/v1/budget/receipts?limit=100", 10),
    };

    const result = { rows: { sessions: 2000, events: 6000, usage_receipts: 10_000 }, db_mb: round(dbBytes / 1048576), plans, sql: sqlBench, http: httpBench };
    saveOut("db", result);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await stopChild(srv?.child);
    rmSync(dir, { recursive: true, force: true });
  }
}

function walkDir(root) {
  const files = [];
  if (!existsSync(root)) return files;
  const stack = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const p = join(cur, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else if (ent.isFile()) files.push({ path: p, size: statSync(p).size });
    }
  }
  return files;
}

function summarizeFiles(root) {
  const files = walkDir(root);
  const total = files.reduce((a, f) => a + f.size, 0);
  const byExt = {};
  for (const f of files) {
    const ext = f.path.endsWith(".js.map") ? ".js.map" : f.path.endsWith(".d.ts") ? ".d.ts" : extname(f.path) || "(none)";
    byExt[ext] = (byExt[ext] ?? 0) + f.size;
  }
  const runtimeOnly = files
    .filter((f) => !f.path.endsWith(".js.map") && !f.path.endsWith(".d.ts"))
    .reduce((a, f) => a + f.size, 0);
  return { files: files.length, total_bytes: total, total_mb: round(total / 1048576, 3), runtime_bytes: runtimeOnly, runtime_mb: round(runtimeOnly / 1048576, 3), by_ext_bytes: byExt };
}

function benchBundle() {
  const renderer = summarizeFiles(join(REPO, "apps/desktop/renderer/dist"));
  const server = summarizeFiles(join(REPO, "apps/server/dist"));
  const contracts = summarizeFiles(join(REPO, "packages/contracts/dist"));
  const gatewayBytes = statSync(join(REPO, "apps/desktop/gateway/server.mjs")).size;
  const themesDir = join(REPO, "apps/server/dist/ui-packs/themes");
  const themes = {};
  for (const ent of readdirSync(themesDir, { withFileTypes: true })) {
    if (ent.isDirectory()) themes[ent.name] = summarizeFiles(join(themesDir, ent.name));
  }
  const appTotal = renderer.total_bytes + server.total_bytes + contracts.total_bytes + gatewayBytes;
  const appRuntimeOnly = renderer.runtime_bytes + server.runtime_bytes + contracts.runtime_bytes + gatewayBytes;
  const result = {
    renderer_dist: renderer,
    server_dist: server,
    contracts_dist: contracts,
    gateway_bytes: gatewayBytes,
    themes,
    combined_app_total_bytes: appTotal,
    combined_app_total_mb: round(appTotal / 1048576, 3),
    combined_app_runtime_only_bytes: appRuntimeOnly,
    combined_app_runtime_only_mb: round(appRuntimeOnly / 1048576, 3),
  };
  saveOut("bundle", result);
  console.log(JSON.stringify(result, null, 2));
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }
  async connect() {
    await new Promise((r, j) => {
      this.ws.addEventListener("open", r, { once: true });
      this.ws.addEventListener("error", j, { once: true });
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".json": "application/json",
};

async function benchTheme(skin) {
  const packId = `nexus-theme-${skin}`;
  const themeDir = join(REPO, "apps/server/dist/ui-packs/themes", packId);
  if (!existsSync(join(themeDir, "index.html"))) {
    throw new Error(`Built theme missing: ${themeDir}`);
  }
  const server = createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (urlPath === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden;background:#0a0b0d}</style></head>
<body><iframe id="f" src="/theme/index.html" sandbox="allow-scripts allow-same-origin"></iframe>
<script>
const f = document.getElementById('f');
window.__themeReady = false;
window.addEventListener('message', (e) => {
  if (e.data && e.data.source === 'nexus-pack' && e.data.type === 'nexus:hello') {
    f.contentWindow.postMessage({
      source: 'nexus-host',
      type: 'nexus:init',
      protocol: 1,
      context: {
        pack: { id: ${JSON.stringify(packId)}, version: '0.1.0' },
        host: {
          theme: 'dark',
          locale: 'zh-CN',
          reduceMotion: false,
          motionIntensity: 2,
          powerSaver: false,
        },
        capabilities: [],
      }
    }, '*');
  }
  if (e.data && e.data.source === 'nexus-pack' && e.data.type === 'nexus:ready') {
    window.__themeReady = true;
  }
});
</script></body></html>`);
      return;
    }
    if (urlPath.startsWith("/theme/")) {
      const rel = urlPath.slice("/theme/".length);
      const target = join(themeDir, rel);
      if (!target.startsWith(themeDir) || !existsSync(target)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": MIME[extname(target)] || "application/octet-stream" });
      res.end(readFileSync(target));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const profileDir = mkdtempSync(join(tmpdir(), `nxc-perf-theme-${skin}-`));
  const cdpPort = 10000 + Math.floor(Math.random() * 40000);

  // 双核口径：OS 层用 taskset -c 0,1 限定 2 核，JS 层将 hardwareConcurrency 钉为 2。
  const chromeArgs = [
    "-c", "0,1", CHROME,
    "--headless=new", "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu",
    "--window-size=1280,820",
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profileDir}`,
    "--remote-allow-origins=*",
    "about:blank",
  ];
  const chrome = spawn("taskset", chromeArgs, { stdio: ["ignore", "ignore", "pipe"], detached: true });
  let cdp;
  try {
    let wsUrl = "";
    for (let i = 0; i < 60; i += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
        const page = list.find((x) => x.type === "page");
        if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break; }
      } catch {}
      await sleep(100);
    }
    if (!wsUrl) throw new Error("CDP target not ready");
    cdp = new Cdp(wsUrl);
    await cdp.connect();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 2, configurable: true });`,
    });
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
    for (let i = 0; i < 40; i += 1) {
      const r = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const f = document.getElementById('f');
          try {
            const d = f?.contentDocument;
            return { ready: Boolean(window.__themeReady), mode: d?.documentElement?.dataset?.renderMode ?? null, canvases: d?.querySelectorAll('canvas').length ?? 0 };
          } catch { return { ready: false, mode: null, canvases: 0 }; }
        })()`,
        returnByValue: true,
      });
      if (r.result?.value?.ready) break;
      await sleep(100);
    }
    await sleep(600); // settle after initial tile/canvas draw

    const measureMs = 3000;
    const t0Cpu = sampleTreeCpu(chrome.pid);
    const w0 = performance.now();
    const evalPromise = cdp.send("Runtime.evaluate", {
      expression: `(async () => {
        const doc = document.getElementById('f').contentDocument;
        const win = document.getElementById('f').contentWindow;
        let mutations = 0;
        const mo = new MutationObserver((list) => { mutations += list.length; });
        mo.observe(doc.documentElement, { subtree: true, attributes: true, attributeFilter: ['style'] });
        const dts = [];
        let last = performance.now();
        const start = last;
        await new Promise((resolve) => {
          function tick(now) {
            dts.push(now - last);
            last = now;
            if (now - start >= ${measureMs}) resolve();
            else win.requestAnimationFrame(tick);
          }
          win.requestAnimationFrame(tick);
        });
        mo.disconnect();
        const elapsed = performance.now() - start;
        const sorted = dts.slice(1).sort((a, b) => a - b);
        const avgDt = sorted.reduce((a, b) => a + b, 0) / Math.max(1, sorted.length);
        const canvases = [...doc.querySelectorAll('canvas')].map((c) => ({ cls: c.className, w: c.width, h: c.height }));
        return {
          render_mode: doc.documentElement.dataset.renderMode ?? 'static',
          hardware_concurrency: win.navigator.hardwareConcurrency,
          elapsed_ms: elapsed,
          raf_frames: sorted.length,
          raf_fps: (sorted.length * 1000) / elapsed,
          avg_frame_ms: avgDt,
          p95_frame_ms: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0,
          max_frame_ms: sorted[sorted.length - 1] ?? 0,
          style_mutations: mutations,
          style_mutations_per_sec: (mutations * 1000) / elapsed,
          canvas_count: canvases.length,
          canvas_pixels_total: canvases.reduce((a, c) => a + c.w * c.h, 0),
          canvases,
        };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    const probe = await evalPromise;
    const wallS = (performance.now() - w0) / 1000;
    const t1Cpu = sampleTreeCpu(chrome.pid);
    const deltaTicks = t1Cpu.ticks - t0Cpu.ticks;
    const cpuSingleCorePct = (deltaTicks / CLK_TCK / wallS) * 100;
    const v = probe.result?.value;
    const result = {
      theme: packId,
      methodology: "taskset -c 0,1; navigator.hardwareConcurrency=2; motionIntensity=2; powerSaver=false; headless software renderer (1280x820)",
      ...v,
      elapsed_ms: round(v.elapsed_ms),
      raf_fps: round(v.raf_fps),
      avg_frame_ms: round(v.avg_frame_ms),
      p95_frame_ms: round(v.p95_frame_ms),
      max_frame_ms: round(v.max_frame_ms),
      style_mutations_per_sec: round(v.style_mutations_per_sec),
      process_tree_pids: t1Cpu.pids,
      idle_cpu_pct_1core: round(cpuSingleCorePct, 2),
      idle_cpu_pct_2cores: round(cpuSingleCorePct / 2, 2),
      tree_rss_mb: round(t1Cpu.rssKb / 1024, 1),
    };
    saveOut(`theme_${skin}`, result);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    cdp?.close();
    await stopChild(chrome, true);
    server.close();
    rmSync(profileDir, { recursive: true, force: true });
  }
}

if (section === "server") await benchServer();
else if (section === "cli") benchCli();
else if (section === "db") await benchDb();
else if (section === "bundle") benchBundle();
else if (section.startsWith("theme:")) await benchTheme(section.slice("theme:".length));
else {
  console.error(`Unknown section: ${section}`);
  process.exit(2);
}
