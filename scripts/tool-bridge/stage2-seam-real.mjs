#!/usr/bin/env node
// 第二阶段缝合真会话：全新数据目录里把五条线一次跑通。
//
// A4 建 MiniMax 供应商（anthropic 兼容端点）→ 凭据从
// ~/.nexuscore-secrets/minimax.env 直接导入口令加密库（明文不经过
// 本脚本、不进环境、不打印）→ Claude Code 实例 → 绑会话（C7 自动
// 绑作用域，零手工授权）→ 真会话经 A8 MCP 桥调 C8 记忆工具 →
// 查三处：记忆条目、B 账本收据、工具审计。
//
// 和 A8 real-call 的区别正是这次要验的：钥匙不是脚本塞进环境的，
// 是实例运行准备从凭据库取的；作用域不是手工 grant 的；用量不只
// 记在证据里，B 的收据表里得有同一笔。
//
// 用法：先 pnpm --filter @nexuscore/server build，再
//   node scripts/tool-bridge/stage2-seam-real.mjs
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROBE_ENV = process.env.NEXUSCORE_PROBE_ENV ?? join(homedir(), "workspace/nexuscore/probe-env-a2");
const EVIDENCE = join(ROOT, "docs/evidence/stage2-seam");
const BASE_URL = "https://api.minimaxi.com/anthropic";
const MODEL = "MiniMax-M3.1-Flash";
const SECRET_FILE = join(homedir(), ".nexuscore-secrets/minimax.env");

// 密钥只为两件事进本进程：脱敏扫描的针。注入走凭据库，不走这里。
const KEY = readFileSync(SECRET_FILE, "utf8")
  .split(/\r?\n/).map((l) => l.match(/^\s*(?:export\s+)?MINIMAX_API_KEY\s*=\s*(.*)\s*$/))
  .find(Boolean)?.[1]?.trim().replace(/^["']|["']$/g, "");
if (!KEY) throw new Error("密钥文件里没有 MINIMAX_API_KEY");
for (const k of Object.keys(process.env)) if (k.startsWith("ANTHROPIC_") || k.startsWith("MINIMAX_")) delete process.env[k];
process.env.DISABLE_TELEMETRY = "1";
process.env.DISABLE_AUTOUPDATER = "1";
process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";

// 这台云机的出网代理带认证，产品明确不支持把带密码的代理 URL 存进库
// （checkUrl 当场拒，这是对的，半截记在报告里）。测试侧起一个只活
// 本次运行的 loopback CONNECT 转发，供应商配的是无认证的本地代理——
// 产品链路（供应商代理 → 子进程 env）照样真跑，密码不进库不进证据。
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
const { ClaudeCodeAdapter } = await import(join(ROOT, "apps/server/dist/adapters/claude-code.js"));

const dir = mkdtempSync(join(tmpdir(), "nexuscore-stage2-seam-"));
const exe = join(PROBE_ENV, "installs/claude-code/node_modules/.bin/claude");
if (!existsSync(exe)) throw new Error(`Claude 二进制不在 ${exe}`);
const adapter = new ClaudeCodeAdapter({
  dataDir: dir, homeDir: join(dir, "home"), exePath: exe,
  isolatedConfigDir: join(dir, "claude-config"),
});
const app = await createApp(
  { NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "stage2-seam" },
  [adapter],
  {
    teams: { startWorker: false }, missions: { startWorker: false },
    nxmAutomation: { startWorker: false },
    a4: { credentials: { backend: "passphrase_vault" } },
  },
);

try {
const steps = [];
app.credentials.initialize("stage2-seam-throwaway-passphrase");
const provider = app.providers.createProvider({
  name: "MiniMax 国内", protocol: "anthropic_compat", base_url: BASE_URL,
  auth_type: "api_key", default_model: MODEL,
  // 子进程环境是白名单的，服务端代理不会自动漏进去——这台云机出网要走
  // 代理，就按产品正门给供应商配代理（地址不进证据）。
  ...(forwarder.url ? { request_overrides: { proxy: forwarder.url } } : {}),
  models: [{ id: MODEL, label: MODEL, source: "user_entered", context_tokens: null, max_output_tokens: null, multimodal: null, efforts: [] }],
});
steps.push({ step: "create_provider", base_url: BASE_URL, credential_set: false });
const imported = app.providers.importProviderCredential(provider.id, {
  kind: "env_file", path: SECRET_FILE, variable: "MINIMAX_API_KEY",
});
steps.push({ step: "import_credential", set: imported.credential.set, backend: imported.credential.backend, warnings: imported.warnings });
const pool = app.providers.createQuotaPool("MiniMax 真测池", "缝合验证：收据要打池标签");
const instance = app.providers.createInstance({
  name: "Claude · MiniMax", harness: "claude-code", provider_id: provider.id, quota_pool_id: pool.id,
});
steps.push({ step: "create_instance", harness: "claude-code", home_mode: instance.home.mode, quota_pool: pool.name });

const ws = join(dir, "workspace"); mkdirSync(ws);
// 用实例开会话走产品 HTTP 端点：未登录的官方目录不该挡住实例会话。
const address = app.server.app.server.address();
const created = await fetch(`http://127.0.0.1:${address.port}/api/v1/instances/${instance.id}/sessions`, {
  method: "POST",
  headers: { authorization: "Bearer stage2-seam", "content-type": "application/json" },
  body: JSON.stringify({ title: "第二阶段缝合验证", workspace_path: ws }),
});
const createdBody = await created.json();
if (created.status !== 201) throw new Error(`实例会话没建起来 ${created.status}: ${JSON.stringify(createdBody).slice(0, 300)}`);
const session = createdBody.session;
const binding = app.memoryScopeBinder.bindSession(session.id);
steps.push({
  step: "bind_session", kind: binding?.kind,
  scopes: binding?.scopes.map((s) => ({ scope_id: s.scope_id, kind: s.kind, reason: s.reason })),
  manual_grants: 0,
});
const projectScope = binding?.scopes.find((s) => s.kind === "project")?.scope_id;
if (!projectScope) throw new Error("会话未绑定 project 作用域");

const PROMPT =
  "这是 NexusCore 第二阶段的缝合验证。请依次做，不要用 Bash 或文件工具：" +
  "1) 调用 nexus_status_session，echo 填 stage2-seam；" +
  `2) 调用 nexus_memory_upsert，把「第二阶段缝合已验证」记进 ${projectScope}（type=project，标题就用这句，` +
  "正文写清这是真实模型经供应商实例、MCP 工具桥和自动作用域绑定写入的验证条目，idempotency_key 填 stage2-seam-1）；" +
  "3) 再用 nexus_memory_search 在同一个作用域搜「缝合」，确认条目查得到；" +
  "4) 用一句话报告回显、写入结果和搜到的标题。";

const started = Date.now();
const turn = await app.runtime.postMessage(session.id, PROMPT);
for (let i = 0; i < 1200; i += 1) {
  if (app.store.getTurn(turn.turn_id)?.status !== "running") break;
  await new Promise((r) => setTimeout(r, 500));
}
const turnRow = app.store.getTurn(turn.turn_id);
const events = app.runtime.eventsPage(0, 1000, session.id).events;
const audit = app.toolBridge.store.listAudit({ sessionId: session.id });
const entries = app.memory.store.listAllMemoryEntries().map((e) => ({
  id: e.id, scope_id: e.scope_id, type: e.type, title: e.title, status: e.status,
  revision: e.revision, source_refs: JSON.parse(e.source_refs_json),
}));
const receipts = app.store.db.prepare("SELECT * FROM usage_receipts").all();
const receiptPools = app.store.db.prepare("SELECT * FROM usage_receipt_pools").all();
const text = events.filter((e) => e.type === "item.text.delta").map((e) => e.data.delta ?? "").join("");

// 数据目录全扫真密钥（加密库里也只该有密文）。
const hits = [];
const walk = (p) => {
  for (const e of readdirSync(p, { withFileTypes: true })) {
    const full = join(p, e.name);
    if (e.isDirectory()) walk(full);
    else if (readFileSync(full).includes(Buffer.from(KEY))) hits.push(full.replace(dir, "<data>"));
  }
};
walk(dir);

const receipt = receipts.find((r) => r.turn_id === turn.turn_id);
const ok =
  turnRow.status === "succeeded" &&
  audit.some((a) => a.tool === "nexus_memory.upsert" && a.result === "ok") &&
  entries.some((e) => e.scope_id === projectScope) &&
  receipt !== undefined && receipt.status === "settled" &&
  receipt.instance_id === instance.id &&
  receiptPools.some((p) => p.receipt_id === receipt.id && p.pool_id === pool.id) &&
  hits.length === 0;

const evidence = {
  recorded_at: new Date().toISOString(),
  method:
    "真实付费调用（青柠授权，输出硬上限 8000 万 token）：全新数据目录，A4 供应商+凭据库导入+Claude 实例，C7 自动作用域，A8 MCP 桥，B 账本。钥匙只在轮次子进程环境里出现，脚本环境里没有 ANTHROPIC_*，结束后全目录扫过。",
  endpoint: BASE_URL, model: MODEL, steps,
  turn: {
    status: turnRow.status, duration_ms: Date.now() - started,
    error: turnRow.error_json ? JSON.parse(turnRow.error_json) : null,
    usage: turnRow.usage_json ? JSON.parse(turnRow.usage_json) : null,
  },
  prompt: PROMPT,
  assistant_text: text.slice(0, 2000),
  memory_entries_after: entries,
  bridge_audit: audit,
  ledger_receipts: receipts,
  ledger_receipt_pools: receiptPools,
  key_scan_hits: hits,
  verdict: ok ? "stage2_seam_verified" : "not_verified_see_evidence",
};
mkdirSync(EVIDENCE, { recursive: true });
const serialized = JSON.stringify(evidence, null, 2);
if (serialized.includes(KEY)) throw new Error("证据里有密钥，拒绝落盘");
writeFileSync(join(EVIDENCE, "claude-code-stage2-seam.json"), `${serialized}\n`);
console.log(`轮次 ${turnRow.status}，审计 ${audit.length}，条目 ${entries.length}，收据 ${receipts.length}，verdict=${evidence.verdict}`);
console.log("收据:", receipt && { status: receipt.status, reserved: receipt.reserved_tokens, settled: receipt.settled_tokens, input: receipt.input_tokens, output: receipt.output_tokens, total: receipt.total_tokens, source: receipt.usage_source, instance: receipt.instance_id === instance.id, model: receipt.model_requested });
console.log("助手:", text.slice(0, 500));
if (turnRow.error_json) console.log("错误:", turnRow.error_json.slice(0, 600));
if (!ok) process.exitCode = 2;
} finally {
  await app.close().catch(() => {});
  forwarder.close();
  rmSync(dir, { recursive: true, force: true });
}
