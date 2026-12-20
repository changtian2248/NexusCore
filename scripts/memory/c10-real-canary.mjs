#!/usr/bin/env node
// C10 真模型 canary：走产品自己的 verify 端点，不另写一套测试逻辑。
//
// 全新数据目录 → MiniMax 供应商（钥匙从 ~/.nexuscore-secrets/ 直接导入
// 口令库，脚本只拿它当脱敏扫描的针）→ Claude Code / cc-haha 实例 →
// POST /memory/takeover/:harness/verify {kind:"model_canary"}。
// canary 会预植原生暗号、真跑两个回合、扫原生落点；证据里记检查结论、
// 用量、账本收据和接管状态，密钥全目录扫过才落盘。
//
// cc-haha 只黑盒官方二进制（官方 Releases .deb 的 Linux sidecar），
// 没克隆没读源码。适配器把 sidecar 名字写死了 Windows 形态，测试侧
// 用软链补上——这是产品在 Linux 上的真缺口，记在证据和报告里。
//
// 用法：先 pnpm --filter @nexuscore/server build，再
//   node scripts/memory/c10-real-canary.mjs [claude-code|cc-haha]
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROBE_ENV = process.env.NEXUSCORE_PROBE_ENV ?? join(homedir(), "workspace/nexuscore/probe-env-a2");
const EVIDENCE = join(ROOT, "docs/evidence/c10-takeover");
const BASE_URL = "https://api.minimaxi.com/anthropic";
const MODEL = "MiniMax-M3.1-Flash";
const SECRET_FILE = join(homedir(), ".nexuscore-secrets/minimax.env");
const HARNESS = process.argv[2] ?? "claude-code";
if (!["claude-code", "cc-haha", "mcode"].includes(HARNESS)) throw new Error("这条脚本只跑能用 MiniMax 实例凭据的家");

const KEY = readFileSync(SECRET_FILE, "utf8")
  .split("\n").map((l) => l.match(/^\s*(?:export\s+)?MINIMAX_API_KEY\s*=\s*(.*)\s*$/))
  .find(Boolean)?.[1].replace(/^["']|["']$/g, "");
if (!KEY) throw new Error("密钥文件里没有 MINIMAX_API_KEY");
for (const k of Object.keys(process.env)) if (k.startsWith("ANTHROPIC_") || k.startsWith("MINIMAX_")) delete process.env[k];
process.env.DISABLE_TELEMETRY = "1";
process.env.DISABLE_AUTOUPDATER = "1";
process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";

// 云机出网代理带认证，产品明确不支持带密码的代理 URL 存库（对的）。
// 测试侧起 loopback CONNECT 转发，同 stage2-seam 的做法。
async function localProxyForwarder() {
  const upstream = process.env.https_proxy || process.env.HTTPS_PROXY;
  if (!upstream) return { url: null, close: () => undefined };
  const u = new URL(upstream);
  if (!u.username) return { url: upstream, close: () => undefined };
  const auth = Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64");
  const server = net.createServer((client) => {
    let buf = Buffer.alloc(0);
    client.once("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const head = buf.toString("latin1");
      const m = head.match(/^CONNECT ([^ ]+) HTTP\/1\.[01]\r\n/);
      if (!m) { client.destroy(); return; }
      const upstreamSocket = net.connect(Number(u.port), u.hostname, () => {
        upstreamSocket.write(`CONNECT ${m[1]} HTTP/1.1\r\nHost: ${m[1]}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
      });
      let upBuf = Buffer.alloc(0);
      const onData = (d) => {
        upBuf = Buffer.concat([upBuf, d]);
        const idx = upBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        upstreamSocket.off("data", onData);
        const status = upBuf.toString("latin1", 0, idx).split("\r\n")[0];
        if (!/ 200 /.test(status)) { client.destroy(); upstreamSocket.destroy(); return; }
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        const rest = upBuf.subarray(idx + 4);
        if (rest.length) client.write(rest);
        const clientRest = buf.subarray(head.indexOf("\r\n\r\n") + 4);
        if (clientRest.length) upstreamSocket.write(clientRest);
        client.pipe(upstreamSocket); upstreamSocket.pipe(client);
      };
      upstreamSocket.on("data", onData);
      upstreamSocket.on("error", () => client.destroy());
      client.on("error", () => upstreamSocket.destroy());
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
const forwarder = await localProxyForwarder();

const { createApp } = await import(join(ROOT, "apps/server/dist/app.js"));
const dir = mkdtempSync(join(tmpdir(), `nexuscore-c10-${HARNESS}-`));
let adapter;
let binaryNote;
if (HARNESS === "claude-code") {
  const { ClaudeCodeAdapter } = await import(join(ROOT, "apps/server/dist/adapters/claude-code.js"));
  const exe = join(PROBE_ENV, "installs/claude-code/node_modules/.bin/claude");
  if (!existsSync(exe)) throw new Error(`Claude 二进制不在 ${exe}`);
  adapter = new ClaudeCodeAdapter({ dataDir: dir, homeDir: join(dir, "home"), exePath: exe, isolatedConfigDir: join(dir, "harness/claude-code/home") });
  binaryNote = "Claude Code 2.1.353（A2 官方隔离安装）";
} else if (HARNESS === "mcode") {
  const { McodeAdapter } = await import(join(ROOT, "apps/server/dist/adapters/mcode.js"));
  mkdirSync(join(dir, "harness/mcode"), { recursive: true });
  writeFileSync(join(dir, "harness/mcode/config.json"), JSON.stringify({ root: join(PROBE_ENV, "installs/mcode-full") }));
  adapter = new McodeAdapter({ dataDir: dir, homeDir: join(dir, "home"), platform: "linux", isolatedDataDir: join(dir, "harness/mcode/home") });
  binaryNote = "mcode 0.8.9（A2 官方隔离安装）；原生记忆关不掉，canary 是来量双写到底多严重的";
} else {
  const { CcHahaAdapter } = await import(join(ROOT, "apps/server/dist/adapters/cc-haha.js"));
  const sidecar = join(PROBE_ENV, "installs/cc-haha/opt/Claude Code Haha/resources/app.asar.unpacked/src-tauri/binaries/claude-sidecar-x86_64-unknown-linux-gnu");
  if (!existsSync(sidecar)) throw new Error(`cc-haha sidecar 不在 ${sidecar}`);
  const ccHome = join(dir, "cc-home");
  mkdirSync(ccHome, { recursive: true });
  // 适配器写死了 Windows sidecar 名；Linux 官方二进制软链过去。
  symlinkSync(sidecar, join(ccHome, "claude-sidecar-x86_64-pc-windows-msvc.exe"));
  adapter = new CcHahaAdapter({ dataDir: dir, homeDir: join(dir, "home"), ccHome, isolatedConfigDir: join(dir, "harness/cc-haha/home") });
  binaryNote = "cc-haha v0.9.6 Linux sidecar（官方 .deb，纯黑盒）；适配器 sidecar 名写死 Windows 形态，测试侧软链补齐，产品 Linux 缺口另记";
}

const app = await createApp(
  { NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "c10-canary" },
  [adapter],
  { teams: { startWorker: false }, missions: { startWorker: false }, nxmAutomation: { startWorker: false }, a4: { credentials: { backend: "passphrase_vault" } } },
);
const address = app.server.app.server.address();
const base = `http://127.0.0.1:${address.port}`;
const call = async (method, path, body) => {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: "Bearer c10-canary", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, json: await r.json() };
};

app.credentials.initialize("c10-canary-throwaway-passphrase");
const provider = app.providers.createProvider({
  name: "MiniMax 国内",
  protocol: HARNESS === "mcode" ? "openai_compat" : "anthropic_compat",
  base_url: HARNESS === "mcode" ? "https://api.minimaxi.com/v1" : BASE_URL,
  auth_type: "api_key", default_model: MODEL,
  ...(forwarder.url ? { request_overrides: { proxy: forwarder.url } } : {}),
  models: [{ id: MODEL, label: MODEL, source: "user_entered", context_tokens: null, max_output_tokens: null, multimodal: null, efforts: [] }],
});
app.providers.importProviderCredential(provider.id, { kind: "env_file", path: SECRET_FILE, variable: "MINIMAX_API_KEY" });
const pool = app.providers.createQuotaPool("MiniMax 真测池", "C10 canary");
const instance = app.providers.createInstance({ name: `${HARNESS} · MiniMax`, harness: HARNESS, provider_id: provider.id, quota_pool_id: pool.id });

// 先看严格闸：canary 之前这家是什么状态
const before = await call("GET", "/api/v1/memory/takeover");
const started = Date.now();
const verify = await call("POST", `/api/v1/memory/takeover/${HARNESS}/verify`, {
  kind: "model_canary", instance_id: instance.id, model: MODEL,
});
const receipts = app.store.db.prepare("SELECT id, status, entry, instance_id, model_requested, input_tokens, output_tokens, total_tokens, usage_source FROM usage_receipts").all();
const sessions = app.store.db.prepare("SELECT id, title FROM sessions").all();
const canarySession = sessions.find((s) => String(s.title).includes("canary"));
const events = canarySession ? app.runtime.eventsPage(0, 1000, canarySession.id).events : [];
const assistantText = events.filter((e) => e.type === "item.text.delta").map((e) => e.data.delta ?? "").join("");
const manifest = await call("GET", "/api/v1/memory/injection-manifest");

const hits = [];
const walk = (p) => {
  for (const e of readdirSync(p, { withFileTypes: true })) {
    const full = join(p, e.name);
    if (e.isDirectory()) walk(full);
    else if (readFileSync(full).includes(Buffer.from(KEY))) hits.push(full.replace(dir, "<data>"));
  }
};
walk(dir);

const evidence = {
  recorded_at: new Date().toISOString(),
  method: "真实付费调用（青柠授权，MiniMax 输出硬上限 8000 万 token，本次只跑 canary 的两个短回合）：全新数据目录，供应商凭据从 ~/.nexuscore-secrets/ 导入口令库，走产品 verify 端点预植原生暗号并扫落点。钥匙只在轮次子进程环境，结束后全目录扫过。",
  harness: HARNESS, binary: binaryNote, endpoint: BASE_URL, model: MODEL,
  duration_ms: Date.now() - started,
  status_before: before.json.harnesses?.[0] ?? null,
  verify_status: verify.status,
  record: verify.json.record ?? verify.json,
  status_after: verify.json.harnesses?.[0] ?? null,
  assistant_text: assistantText.slice(0, 4000),
  ledger_receipts: receipts,
  manifest_entries: manifest.json.entries ?? [],
  key_scan_hits: hits,
};
mkdirSync(EVIDENCE, { recursive: true });
const serialized = JSON.stringify(evidence, null, 2);
if (serialized.includes(KEY)) throw new Error("证据里有密钥，拒绝落盘");
writeFileSync(join(EVIDENCE, `${HARNESS}-model-canary.json`), `${serialized}\n`);
console.log(HARNESS, "verify", verify.status, "checks:", (evidence.record.checks ?? []).map((c) => `${c.id}=${c.status}`).join(" "));
console.log("usage:", evidence.record.usage, "state:", evidence.status_after?.state, "key hits:", hits.length);
console.log("助手:", assistantText.slice(0, 800));
await app.close();
forwarder.close();
rmSync(dir, { recursive: true, force: true });
