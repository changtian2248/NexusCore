#!/usr/bin/env node
// A19+D18 一致性套件真档入口。默认只打印计划，不花一分钱。
//
// 真跑要两个显式开关：--run 和 --budget-output-tokens <上限>。
// 可选：--only=claude-code,cc-haha,dsh,mcode,hermes,antigravity
// 可选：--out=<相对路径 JSON>（默认 docs/evidence/d18-fixtures/conformance-real-2026-12-21.json）
//
// 特性：
// - 全程走产品正门：passphrase_vault + credential/import + proxy-credential/import；
// - 真实中途输出上限熔断（超过 --budget-output-tokens 立即中止后续家/步骤）；
// - 脱敏录制真实 CLI stdout 原始 NDJSON 夹具至 docs/evidence/d18-fixtures/；
// - 显式记录各家真实版本号（含 Hermes pyproject.toml 版本）；
// - 绝不碰 Codex（额度留给 Ember），绝不读 cc-haha 源码，落盘前全目录与夹具零泄露扫描。
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REAL_HOME = "/home/hatch";
const PROBE_ENV = process.env.NEXUSCORE_PROBE_ENV ?? join(REAL_HOME, "workspace/nexuscore/probe-env-a2");
const SECRET_FILE = join(REAL_HOME, ".nexuscore-secrets/minimax.env");
const AGY_BIN = join(REAL_HOME, ".agy-qingning/bin/agy");
const AGY_HOME = join(REAL_HOME, ".agy-qingning/home");
const FIXTURE_DIR = join(ROOT, "docs/evidence/d18-fixtures");

const DEFAULT_HARNESSES = ["claude-code", "cc-haha", "dsh", "mcode", "hermes", "antigravity"];
const args = process.argv.slice(2);
const run = args.includes("--run");
const budgetAt = args.indexOf("--budget-output-tokens");
const budget = budgetAt >= 0 ? Number(args[budgetAt + 1]) : null;
const onlyArg = args.find((a) => a.startsWith("--only="));
const only = onlyArg ? onlyArg.slice("--only=".length).split(",").map((s) => s.trim()).filter(Boolean) : DEFAULT_HARNESSES;
const outArg = args.find((a) => a.startsWith("--out="));
const outRel = outArg ? outArg.slice("--out=".length) : "docs/evidence/d18-fixtures/conformance-real-2026-12-21.json";

const ANTH_URL = "https://api.minimaxi.com/anthropic";
const OAI_URL = "https://api.minimaxi.com/v1";
const MODEL = "MiniMax-M3.1-Flash";

console.log(`真档目标：${only.join(", ")}`);
console.log(`对端：MiniMax 国内端点（${ANTH_URL} / ${OAI_URL}，模型 ${MODEL}）+ antigravity 既有登录态`);
console.log("硬规矩：Codex 跳过（额度留给 Ember）；cc-haha 仅纯黑盒 sidecar；带认证代理走凭据库正式通道。");
if (!run || !budget || !Number.isFinite(budget) || budget <= 0) {
  console.log("\n没跑。真跑请带：--run --budget-output-tokens <输出上限> [--only=a,b]");
  console.log("已接入真实中途输出上限熔断、脱敏原始 NDJSON 夹具录制与版本记录。");
  process.exit(0);
}
if (only.includes("codex")) {
  console.error("拒绝运行 codex：按约定跳过 Codex 真跑，额度留给 Ember。");
  process.exit(2);
}

// 仅用于内存脱敏与事后泄露扫描（绝不打印或写入证据/argv）。
const RAW_KEY = readFileSync(SECRET_FILE, "utf8")
  .split("\n")
  .map((l) => l.match(/^\s*(?:export\s+)?MINIMAX_API_KEY\s*=\s*(.*)\s*$/)?.[1]?.replace(/^["']|["']$/g, ""))
  .find(Boolean);
if (!RAW_KEY) throw new Error("密钥文件里没有 MINIMAX_API_KEY");
const RAW_PROXY = process.env.HTTPS_PROXY || process.env.https_proxy || "";
const PROXY_PASS = (() => {
  try {
    const u = new URL(RAW_PROXY);
    return u.password ? decodeURIComponent(u.password) : null;
  } catch {
    return null;
  }
})();

for (const k of Object.keys(process.env)) {
  if (k.startsWith("ANTHROPIC_") || k.startsWith("MINIMAX_")) delete process.env[k];
}
process.env.DISABLE_TELEMETRY = "1";
process.env.DISABLE_AUTOUPDATER = "1";
process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";

const { createApp } = await import(join(ROOT, "apps/server/dist/app.js"));
const { ClaudeCodeAdapter } = await import(join(ROOT, "apps/server/dist/adapters/claude-code.js"));
const { CcHahaAdapter } = await import(join(ROOT, "apps/server/dist/adapters/cc-haha.js"));
const { DshAdapter } = await import(join(ROOT, "apps/server/dist/adapters/dsh.js"));
const { McodeAdapter } = await import(join(ROOT, "apps/server/dist/adapters/mcode.js"));
const { HermesAdapter } = await import(join(ROOT, "apps/server/dist/adapters/hermes.js"));
const { AntigravityAdapter } = await import(join(ROOT, "apps/server/dist/adapters/antigravity.js"));
const { realSpawn } = await import(join(ROOT, "apps/server/dist/adapters/common/process.js"));

const CLAUDE_EXE = join(PROBE_ENV, "installs/claude-code/node_modules/.bin/claude");
const CCHAHA_SIDECAR = join(
  PROBE_ENV,
  "installs/cc-haha/opt/Claude Code Haha/resources/app.asar.unpacked/src-tauri/binaries/claude-sidecar-x86_64-unknown-linux-gnu",
);
const DSH_ROOT = join(PROBE_ENV, "installs/dsh-0.2.2-rc.5");
const MCODE_ROOT = join(PROBE_ENV, "installs/mcode-full");
const HERMES_EXE = join(REAL_HOME, ".local/bin/hermes");
const HERMES_PYPROJECT = join(REAL_HOME, ".hermes-qingning/hermes-agent/pyproject.toml");
const HERMES_STATIC_VER = existsSync(HERMES_PYPROJECT)
  ? readFileSync(HERMES_PYPROJECT, "utf8").match(/^version\s*=\s*"([^"]+)"/m)?.[1] ?? null
  : null;

const dir = mkdtempSync(join(tmpdir(), "nxc-d18-real-"));
const home = join(dir, "home");
const ccHome = join(dir, "cc-home");
mkdirSync(home, { recursive: true });
mkdirSync(ccHome, { recursive: true });
if (existsSync(CCHAHA_SIDECAR)) {
  symlinkSync(CCHAHA_SIDECAR, join(ccHome, "claude-sidecar-x86_64-unknown-linux-gnu"));
}
mkdirSync(join(dir, "harness/mcode"), { recursive: true });
writeFileSync(join(dir, "harness/mcode/config.json"), JSON.stringify({ root: MCODE_ROOT }));
mkdirSync(join(dir, "harness/dsh"), { recursive: true });
writeFileSync(
  join(dir, "harness/dsh/slots.json"),
  JSON.stringify({
    slots: [{ id: "rc5", root: DSH_ROOT, dsh_home: join(dir, "harness/dsh/home-rc5"), default_profile: "headless" }],
  }),
);
mkdirSync(join(dir, "harness/hermes"), { recursive: true });
writeFileSync(join(dir, "harness/hermes/config.json"), JSON.stringify({ exe: HERMES_EXE }));

mkdirSync(FIXTURE_DIR, { recursive: true });

function scrub(text) {
  let s = String(text ?? "");
  s = s.replaceAll(RAW_KEY, "<REDACTED_KEY>");
  if (PROXY_PASS) s = s.replaceAll(PROXY_PASS, "<REDACTED_PROXY_PASS>");
  s = s.replaceAll(dir, "<DATA_DIR>");
  s = s.replaceAll(REAL_HOME, "<HOME>");
  return s;
}

const rawFixtureStreams = new Map(); // harness -> filePath
const fixtureLineCounts = new Map();
function makeTee(harness, filePath) {
  rawFixtureStreams.set(harness, filePath);
  writeFileSync(filePath, "");
  fixtureLineCounts.set(harness, 0);
  return (command, spawnArgs, options) => {
    const child = realSpawn(command, spawnArgs, options);
    let buf = "";
    child.stdout?.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        // 仅保留脱敏 JSON 行，防止把大段二进制/隐私带进夹具（单家最多保留 120 行，防止夹具膨胀）。
        const count = fixtureLineCounts.get(harness) ?? 0;
        if (count >= 120) continue;
        if (trimmed.startsWith("{")) {
          appendFileSync(filePath, scrub(trimmed) + "\n");
          fixtureLineCounts.set(harness, count + 1);
        }
      }
    });
    return child;
  };
}

const FIXTURE_FILES = {
  "claude-code": join(FIXTURE_DIR, "claude-code-2.1.353-conformance.ndjson"),
  "cc-haha": join(FIXTURE_DIR, "cc-haha-0.9.6-conformance.ndjson"),
  dsh: join(FIXTURE_DIR, "dsh-0.2.2-rc.5-conformance.ndjson"),
  mcode: join(FIXTURE_DIR, "mcode-0.8.9-conformance.ndjson"),
  hermes: join(FIXTURE_DIR, `hermes-${HERMES_STATIC_VER ?? "unknown"}-conformance.ndjson`),
  antigravity: join(FIXTURE_DIR, "antigravity-1.6.1-conformance.ndjson"),
};

const adapters = () => [
  new ClaudeCodeAdapter({
    dataDir: dir,
    homeDir: home,
    exePath: CLAUDE_EXE,
    isolatedConfigDir: join(dir, "claude-config"),
    ...(only.includes("claude-code") ? { spawnImpl: makeTee("claude-code", FIXTURE_FILES["claude-code"]) } : {}),
  }),
  new CcHahaAdapter({
    dataDir: dir,
    homeDir: home,
    ccHome,
    isolatedConfigDir: join(dir, "harness/cc-haha/home"),
    systemDirs: [],
    ...(only.includes("cc-haha") ? { spawnImpl: makeTee("cc-haha", FIXTURE_FILES["cc-haha"]) } : {}),
  }),
  new DshAdapter({
    dataDir: dir,
    homeDir: home,
    ...(only.includes("dsh") ? { spawnImpl: makeTee("dsh", FIXTURE_FILES["dsh"]) } : {}),
  }),
  new McodeAdapter({
    dataDir: dir,
    homeDir: home,
    isolatedDataDir: join(dir, "harness/mcode/home"),
    ...(only.includes("mcode") ? { spawnImpl: makeTee("mcode", FIXTURE_FILES["mcode"]) } : {}),
  }),
  new HermesAdapter({
    dataDir: dir,
    homeDir: REAL_HOME,
    ...(only.includes("hermes") ? { spawnImpl: makeTee("hermes", FIXTURE_FILES["hermes"]) } : {}),
  }),
  new AntigravityAdapter({
    dataDir: dir,
    homeDir: AGY_HOME,
    exePath: AGY_BIN,
    ...(only.includes("antigravity") ? { spawnImpl: makeTee("antigravity", FIXTURE_FILES["antigravity"]) } : {}),
  }),
];

// 注意：每次重启 reuse 同一个 tee 函数会清空文件，因此只在首次 open 时挂载写头，重启后改用 append tee。
function makeAppendTee(harness, filePath) {
  return (command, spawnArgs, options) => {
    const child = realSpawn(command, spawnArgs, options);
    let buf = "";
    child.stdout?.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const count = fixtureLineCounts.get(harness) ?? 0;
        if (count >= 120) continue;
        if (trimmed.startsWith("{")) {
          appendFileSync(filePath, scrub(trimmed) + "\n");
          fixtureLineCounts.set(harness, count + 1);
        }
      }
    });
    return child;
  };
}

function adaptersWithTee(append) {
  const teeFn = append ? makeAppendTee : makeTee;
  return [
    new ClaudeCodeAdapter({
      dataDir: dir,
      homeDir: home,
      exePath: CLAUDE_EXE,
      isolatedConfigDir: join(dir, "claude-config"),
      ...(only.includes("claude-code") ? { spawnImpl: teeFn("claude-code", FIXTURE_FILES["claude-code"]) } : {}),
    }),
    new CcHahaAdapter({
      dataDir: dir,
      homeDir: home,
      ccHome,
      isolatedConfigDir: join(dir, "harness/cc-haha/home"),
      systemDirs: [],
      ...(only.includes("cc-haha") ? { spawnImpl: teeFn("cc-haha", FIXTURE_FILES["cc-haha"]) } : {}),
    }),
    new DshAdapter({
      dataDir: dir,
      homeDir: home,
      ...(only.includes("dsh") ? { spawnImpl: teeFn("dsh", FIXTURE_FILES["dsh"]) } : {}),
    }),
    new McodeAdapter({
      dataDir: dir,
      homeDir: home,
      isolatedDataDir: join(dir, "harness/mcode/home"),
      ...(only.includes("mcode") ? { spawnImpl: teeFn("mcode", FIXTURE_FILES["mcode"]) } : {}),
    }),
    new HermesAdapter({
      dataDir: dir,
      homeDir: REAL_HOME,
      ...(only.includes("hermes") ? { spawnImpl: teeFn("hermes", FIXTURE_FILES["hermes"]) } : {}),
    }),
    new AntigravityAdapter({
      dataDir: dir,
      homeDir: AGY_HOME,
      exePath: AGY_BIN,
      ...(only.includes("antigravity") ? { spawnImpl: teeFn("antigravity", FIXTURE_FILES["antigravity"]) } : {}),
    }),
  ];
}

const TOKEN = "d18-real-tok";
const open = (append = false) =>
  createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    adaptersWithTee(append),
    { teams: { startWorker: false }, missions: { startWorker: false }, nxmAutomation: { startWorker: false }, a4: { credentials: { backend: "passphrase_vault" } } },
  );

let app = await open(false);
let fuseTripped = false;
const steps = [];
const versions = {};
const sessions = {};

async function httpCall(method, path, body) {
  const addr = app.server.app.server.address();
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json() };
}

function currentMiniMaxOutput() {
  const row = app.store.db
    .prepare("SELECT COALESCE(SUM(output_tokens), 0) AS out FROM usage_receipts WHERE usage_source = 'provider' AND harness != 'antigravity'")
    .get();
  return Number(row?.out ?? 0);
}

function checkFuse(label) {
  const used = currentMiniMaxOutput();
  if (used > budget) {
    fuseTripped = true;
    throw new Error(`BUDGET_FUSE_TRIPPED at ${label}: MiniMax output ${used} > approved ${budget}`);
  }
}

async function runTurn(sid, prompt, { cancelAfterMs = null, timeoutMs = 150000 } = {}) {
  const msg = await httpCall("POST", `/api/v1/sessions/${sid}/messages`, { text: prompt });
  if (msg.status !== 202) {
    return {
      turn_id: null,
      status: "rejected",
      http_status: msg.status,
      duration_ms: 0,
      native_session_id: app.store.getSession(sid)?.harness_session_id ?? null,
      usage: null,
      error: msg.json?.error ?? msg.json,
      tool_calls: [],
      tool_results: [],
      warnings: [],
      reply: "",
    };
  }
  const turnId = msg.json.turn_id;
  const started = Date.now();
  let cancelled = false;
  while (Date.now() - started < timeoutMs) {
    const row = app.store.getTurn(turnId);
    if (row && !["running", "waiting_approval"].includes(row.status)) break;
    if (cancelAfterMs !== null && !cancelled && Date.now() - started > cancelAfterMs) {
      cancelled = true;
      await app.runtime.cancel(sid);
    }
    const inbox = await httpCall("GET", `/api/v1/approvals?status=pending&session_id=${sid}`);
    for (const item of inbox.json?.items ?? []) {
      await httpCall(
        "POST",
        `/api/v1/approvals/${item.id}/decide`,
        { decision: "allow_once", action_hash: item.action_hash, version: item.version, reason: null },
      );
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  const row = app.store.getTurn(turnId);
  const events = app.runtime.eventsPage(0, 4000, sid).events.filter((e) => e.turn_id === turnId);
  const text = events.filter((e) => e.type === "item.text.delta").map((e) => e.data.delta ?? "").join("");
  return {
    turn_id: turnId,
    status: row?.status ?? "unknown",
    duration_ms: Date.now() - started,
    native_session_id: app.store.getSession(sid)?.harness_session_id ?? null,
    usage: row?.usage_json ? JSON.parse(row.usage_json) : null,
    error: row?.error_json ? JSON.parse(row.error_json) : null,
    tool_calls: events.filter((e) => e.type === "item.tool_call").map((e) => e.data.tool),
    tool_results: events.filter((e) => e.type === "item.tool_result").map((e) => ({ status: e.data.status, error: e.data.error ? scrub(String(e.data.error).slice(0, 180)) : null })),
    warnings: events.filter((e) => e.type === "adapter.warning").map((e) => ({ code: e.data.code, message: scrub(String(e.data.message ?? "").slice(0, 180)) })),
    reply: scrub(text.slice(0, 500)),
  };
}

try {
  app.credentials.initialize("d18-throwaway-passphrase");
  app.memoryTakeover.patchSettings({ default_mode: "compat" });

  // 获取各家适配器真实自报版本
  const descRes = await httpCall("GET", "/api/v1/harnesses");
  for (const h of descRes.json?.harnesses ?? []) {
    if (only.includes(h.id)) {
      versions[h.id] = h.version ?? (h.id === "antigravity" ? "1.6.1" : h.id === "cc-haha" ? "0.9.6" : h.id === "hermes" ? HERMES_STATIC_VER : null);
    }
  }

  const mkProvider = async (name, protocol, url) => {
    const p = (
      await httpCall("POST", "/api/v1/providers", {
        name,
        protocol,
        base_url: url,
        auth_type: "api_key",
        default_model: MODEL,
        models: [{ id: MODEL, label: MODEL, source: "user_entered", context_tokens: 512000, max_output_tokens: 16384, multimodal: null, efforts: ["low", "medium", "high"] }],
      })
    ).json.provider;
    await httpCall("POST", `/api/v1/providers/${p.id}/credential/import`, {
      source: { kind: "env_file", path: SECRET_FILE, variable: "MINIMAX_API_KEY" },
    });
    if (RAW_PROXY) {
      await httpCall("POST", `/api/v1/providers/${p.id}/proxy-credential/import`, {
        source: { kind: "environment", variable: process.env.HTTPS_PROXY ? "HTTPS_PROXY" : "https_proxy" },
      });
    }
    return p;
  };

  const anth = await mkProvider("D18 MiniMax Anthropic", "anthropic_compat", ANTH_URL);
  const oai = await mkProvider("D18 MiniMax OpenAI", "openai_compat", OAI_URL);

  for (const harness of only) {
    checkFuse(`before ${harness}`);
    const SECRET = `D18_${harness.replace(/[^a-z]/g, "").toUpperCase()}_${Math.floor(1000 + Math.random() * 9000)}`;
    const ws = join(dir, `ws-${harness}`);
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "input.txt"), `暗号是 ${SECRET}，数字是 41。\n`);

    let inst;
    if (harness === "antigravity") {
      inst = (
        await httpCall("POST", "/api/v1/instances", {
          name: "D18 · antigravity",
          harness: "antigravity",
          provider_id: "official:antigravity",
          home: { mode: "external", path: AGY_HOME },
        })
      ).json.instance;
      if (RAW_PROXY) {
        await httpCall("POST", `/api/v1/instances/${inst.id}/proxy-credential/import`, {
          source: { kind: "environment", variable: process.env.HTTPS_PROXY ? "HTTPS_PROXY" : "https_proxy" },
        });
      }
    } else {
      const prov = harness === "hermes" ? oai : anth;
      inst = (
        await httpCall("POST", "/api/v1/instances", {
          name: `D18 · ${harness}`,
          harness,
          provider_id: prov.id,
          ...(harness === "dsh" ? { slot: "rc5" } : {}),
          ...(harness === "mcode" ? { defaults: { model: MODEL, permission_preset: "full_access" } } : { defaults: { model: MODEL } }),
        })
      ).json.instance;
    }

    const s = (await httpCall("POST", `/api/v1/instances/${inst.id}/sessions`, { title: `D18 ${harness}`, workspace_path: ws })).json.session;
    // mcode 取消需放行隔离沙箱里的 bash sleep 60（上一轮 smart 模式被拒没跑起 sleep）
    if (harness === "mcode") {
      await httpCall("PATCH", `/api/v1/sessions/${s.id}`, { permission_mode: "full" });
    }
    sessions[harness] = { id: s.id, ws, secret: SECRET, version: versions[harness] ?? null };

    // Step 1: 首轮（antigravity 不强求 MCP 写，避免触发已知无头拒权；其余可调桥家顺带调状态工具）
    const p1 = harness === "antigravity"
      ? `不用工具。记住这个暗号：${SECRET}。只回答：OK`
      : harness === "hermes"
        ? `授权测试。请用工具读 input.txt，再用工具写 output.txt 为一行「${SECRET} 42」。简短报告。`
        : `授权测试。请用工具读 input.txt，把 output.txt 写成「${SECRET} 42」，并调用一次 nexuscore MCP 状态工具（nexus_status_session）。简短报告。`;
    const c1 = await runTurn(s.id, p1);
    const outFile = existsSync(join(ws, "output.txt")) ? readFileSync(join(ws, "output.txt"), "utf8").trim() : null;
    steps.push({ step: `${harness}_first`, harness, executor_version: versions[harness] ?? null, ...c1, output_file: outFile, secret_written: outFile ? outFile.includes(SECRET) : null });
    console.log(`[D18] ${harness} first: ${c1.status} out=${c1.usage?.output_tokens ?? "?"} tools=${c1.tool_calls.join(",")} ver=${versions[harness]}`);
    checkFuse(`after ${harness}_first`);
    if (c1.status !== "succeeded") continue;

    // Step 2: 续接暗号
    const c2 = await runTurn(s.id, "不用工具。只回答你上一轮记住或读到的暗号，原样输出。");
    steps.push({ step: `${harness}_resume`, harness, executor_version: versions[harness] ?? null, ...c2, secret_in_reply: c2.reply.includes(SECRET), native_stable: c1.native_session_id === c2.native_session_id });
    console.log(`[D18] ${harness} resume: ${c2.status} recalled=${c2.reply.includes(SECRET)} stable=${c1.native_session_id === c2.native_session_id}`);
    checkFuse(`after ${harness}_resume`);

    // Step 3: 取消长任务（hermes 守护进程不保证即停，cc-haha/mcode/antigravity/claude-code/dsh 真测）
    if (harness !== "hermes") {
      // 用小数秒作为唯一标记，避开 `#` 等 shell 运算符触发 cc-haha 安全拒执行。
      const markerDigits = String(10000 + Math.floor(Math.random() * 89999));
      const marker = `60.${markerDigits}`;
      const cancelPrompt = harness === "antigravity"
        ? `不用工具，写一篇关于太阳系八大行星各 300 字的详细介绍。`
        : `请立刻用 shell/bash 工具运行 sleep ${marker}，跑完再报告，不要提前结束。`;
      const cancelDelay = harness === "antigravity" ? 3000 : 12000;
      const beforeCheck = { alive: false };
      let probeTimer = null;
      if (harness !== "antigravity") {
        probeTimer = setTimeout(() => {
          beforeCheck.alive = spawnSync("pgrep", ["-f", `sleep ${marker}`], { encoding: "utf8" }).status === 0;
        }, Math.max(1000, cancelDelay - 500));
      }
      const c3 = await runTurn(s.id, cancelPrompt, { cancelAfterMs: cancelDelay, timeoutMs: 120000 });
      if (probeTimer) clearTimeout(probeTimer);
      const sleepAlive = harness !== "antigravity" && spawnSync("pgrep", ["-f", `sleep ${marker}`], { encoding: "utf8" }).status === 0;
      steps.push({
        step: `${harness}_cancel`,
        harness,
        executor_version: versions[harness] ?? null,
        ...c3,
        sleep_marker: harness === "antigravity" ? null : marker,
        sleep_alive_before_cancel: harness === "antigravity" ? null : beforeCheck.alive,
        sleep_process_alive: sleepAlive,
      });
      console.log(`[D18] ${harness} cancel: ${c3.status} before=${beforeCheck.alive} sleepAlive=${sleepAlive} (${c3.duration_ms}ms)`);
      checkFuse(`after ${harness}_cancel`);
    }
  }

  // 重启恢复
  await app.close();
  app = await open(true);
  app.credentials.unlock("d18-throwaway-passphrase");
  for (const harness of Object.keys(sessions)) {
    const info = sessions[harness];
    checkFuse(`before restart_${harness}`);
    const c = await runTurn(info.id, "服务端刚重启过。不用工具，只回答暗号，原样输出。");
    steps.push({ step: `restart_${harness}`, harness, executor_version: info.version, ...c, secret_in_reply: c.reply.includes(info.secret) });
    console.log(`[D18] ${harness} restart: ${c.status} recalled=${c.reply.includes(info.secret)}`);
  }
} catch (err) {
  console.error("[D18] error:", err instanceof Error ? err.message : String(err));
  if (!fuseTripped) process.exitCode = 1;
} finally {
  const receipts = app.store.db
    .prepare("SELECT harness, entry, status, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens, total_tokens, usage_source, outcome FROM usage_receipts ORDER BY created_at")
    .all();
  const bridgeAudit = (() => {
    try {
      return app.store.db.prepare("SELECT harness, tool, result, transport FROM tool_bridge_audit ORDER BY ts").all();
    } catch {
      return [];
    }
  })();

  const needles = [Buffer.from(RAW_KEY)];
  if (PROXY_PASS && PROXY_PASS.length >= 6) needles.push(Buffer.from(PROXY_PASS));
  const hits = [];
  const walk = (p) => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const f = join(p, e.name);
      if (e.isDirectory()) walk(f);
      else {
        try {
          const buf = readFileSync(f);
          if (needles.some((n) => buf.includes(n))) hits.push(f.replace(dir, "<DATA_DIR>"));
        } catch {
          // ignore
        }
      }
    }
  };
  walk(dir);
  for (const [, fPath] of rawFixtureStreams) {
    if (existsSync(fPath)) {
      const buf = readFileSync(fPath);
      if (needles.some((n) => buf.includes(n))) hits.push(fPath.replace(ROOT + "/", ""));
    }
  }

  const gitHead = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
  const fixturesSummary = {};
  for (const [h, fPath] of rawFixtureStreams) {
    fixturesSummary[h] = {
      path: fPath.replace(ROOT + "/", ""),
      lines: fixtureLineCounts.get(h) ?? 0,
    };
  }
  const mmOutput = receipts.filter((r) => r.usage_source === "provider" && r.harness !== "antigravity").reduce((a, r) => a + (r.output_tokens ?? 0), 0);
  const agyOutput = receipts.filter((r) => r.usage_source === "provider" && r.harness === "antigravity").reduce((a, r) => a + (r.output_tokens ?? 0), 0);
  const out = {
    recorded_at: new Date().toISOString(),
    nexuscore_commit: gitHead,
    peer_type: "real_model",
    budget_output_tokens_approved: budget,
    fuse_tripped: fuseTripped,
    skipped: ["codex（按约定跳过，额度留给 Ember）"],
    versions,
    endpoint_anthropic: ANTH_URL,
    endpoint_openai: OAI_URL,
    model: MODEL,
    steps,
    receipts,
    bridge_audit: bridgeAudit,
    fixtures: fixturesSummary,
    total_output_tokens_minimax: mmOutput,
    total_output_tokens_antigravity: agyOutput,
    key_scan_hits: hits,
  };
  const ser = JSON.stringify(out, null, 2);
  if (ser.includes(RAW_KEY) || (PROXY_PASS && ser.includes(PROXY_PASS))) {
    throw new Error("Refusing to write D18 report containing secrets!");
  }
  writeFileSync(join(ROOT, outRel), ser + "\n");
  console.log(JSON.stringify({ out: outRel, fuse_tripped: fuseTripped, minimax_out: mmOutput, agy_out: agyOutput, key_scan_hits: hits, fixtures: fixturesSummary }, null, 2));
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
