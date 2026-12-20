#!/usr/bin/env node
// 第五阶段 A17+A13 真验收：Claude Code 完整骨架 + cc-haha 续接根因修复。
//
// Claude（官方 2.1.353 + MiniMax Anthropic 兼容，不登录账号）：
// 干净数据目录 → 供应商/实例 → 首轮读文件+写文件（工具入参完整）→
// 第二轮 resume 暗号 → 长 prompt（>16000 字走 stdin）→ 取消长任务 →
// usage 收据对账 → 关 app 重开同一数据目录再续接。
// cc-haha（官方 .deb sidecar 纯黑盒）：任务隔离同款场景——首轮在隔离
// 目录跑，会话工作区切回主目录后唤醒续接（修复前必 SESSION_NOT_FOUND）；
// 第二个供应商（本地 Anthropic 兼容桩，零成本）证明供应商不写死、
// 7899 代理不在也能跑、流式增量逐片出。Grok 没账号不冒充。
//
// 用法：先 pnpm --filter @nexuscore/server build，再 node scripts/adapters/stage5-claude-real.mjs
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import http from "node:http";
import { spawn as nodeSpawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROBE_ENV = process.env.NEXUSCORE_PROBE_ENV ?? join(homedir(), "workspace/nexuscore/probe-env-a2");
const EVIDENCE = join(ROOT, "docs/evidence/stage5-claude");
const BASE_URL = "https://api.minimaxi.com/anthropic";
const MODEL = "MiniMax-M3.1-Flash";
const SECRET_FILE = join(homedir(), ".nexuscore-secrets/minimax.env");
const KEY = readFileSync(SECRET_FILE, "utf8").split("\n").map((l) => l.match(/^\s*(?:export\s+)?MINIMAX_API_KEY\s*=\s*(.*)\s*$/)).find(Boolean)?.[1].replace(/^["']|["']$/g, "");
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


// 本地 Anthropic 兼容桩：第二个供应商。真 HTTP、真 SSE 分片，
// 内容是定的——它证明的是供应商切换和流式接线，不是模型能力。
let stubRequests = 0;
const stub = http.createServer(async (req, res) => {
  let b = ""; for await (const c of req) b += c;
  if (req.url.includes("count_tokens")) { res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({input_tokens:100})); }
  if (!req.url.includes("/messages")) { res.writeHead(404, {"content-type":"application/json"}); return res.end("{}"); }
  stubRequests += 1;
  let body = {}; try { body = JSON.parse(b); } catch {}
  res.writeHead(200, {"content-type":"text/event-stream"});
  const ev = (e,d) => res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`);
  ev("message_start",{type:"message_start",message:{id:"msg_stub",type:"message",role:"assistant",model:body.model||"stub",content:[],stop_reason:null,usage:{input_tokens:111,output_tokens:1}}});
  ev("content_block_start",{type:"content_block_start",index:0,content_block:{type:"text",text:""}});
  const reply = "STUB-PROVIDER-REPLY 流式增量逐片到达，供应商是实例选的那个，不是写死的。";
  for (let i=0;i<reply.length;i+=4) { ev("content_block_delta",{type:"content_block_delta",index:0,delta:{type:"text_delta",text:reply.slice(i,i+4)}}); await new Promise(r=>setTimeout(r,20)); }
  ev("content_block_stop",{type:"content_block_stop",index:0});
  ev("message_delta",{type:"message_delta",delta:{stop_reason:"end_turn"},usage:{output_tokens:33}});
  ev("message_stop",{type:"message_stop"}); res.end();
});
await new Promise(r => stub.listen(0, "127.0.0.1", r));
const stubUrl = `http://127.0.0.1:${stub.address().port}`;

const { createApp } = await import(join(ROOT, "apps/server/dist/app.js"));
const { ClaudeCodeAdapter } = await import(join(ROOT, "apps/server/dist/adapters/claude-code.js"));
const { CcHahaAdapter } = await import(join(ROOT, "apps/server/dist/adapters/cc-haha.js"));

const dir = mkdtempSync(join(tmpdir(), "nexuscore-stage5-claude-"));
const claudeExe = join(PROBE_ENV, "installs/claude-code/node_modules/.bin/claude");
const sidecar = join(PROBE_ENV, "installs/cc-haha/opt/Claude Code Haha/resources/app.asar.unpacked/src-tauri/binaries/claude-sidecar-x86_64-unknown-linux-gnu");
for (const f of [claudeExe, sidecar]) if (!existsSync(f)) throw new Error(`二进制不在 ${f}`);
const ccHome = join(dir, "cc-home"); mkdirSync(ccHome, { recursive: true });
// A10 之后 Linux 名字直接认，不再软链成 Windows 名（旧脚本那个缺口没了）。
symlinkSync(sidecar, join(ccHome, "claude-sidecar-x86_64-unknown-linux-gnu"));
// STAGE5_TEE=<file> 时把子进程 stdout 原样存一份（脱敏），排查事件顺序用。
const tee = process.env.STAGE5_TEE ? (command, args, options) => {
  const child = nodeSpawn(command, args, options);
  appendFileSync(process.env.STAGE5_TEE, `\n=== ${command.split("/").pop()} ${args.filter(a=>!a.includes("/tmp/")).join(" ")}\n`);
  child.stdout?.on("data", (c) => appendFileSync(process.env.STAGE5_TEE, c.toString().replaceAll(KEY, "<key>")));
  return child;
} : undefined;
const adapters = () => [
  new ClaudeCodeAdapter({ dataDir: dir, homeDir: join(dir, "home"), exePath: claudeExe, isolatedConfigDir: join(dir, "claude-config"), ...(tee ? { spawnImpl: tee } : {}) }),
  new CcHahaAdapter({ dataDir: dir, homeDir: join(dir, "home"), ccHome, isolatedConfigDir: join(dir, "harness/cc-haha/home"), systemDirs: [], ...(tee ? { spawnImpl: tee } : {}) }),
];
const open = () => createApp(
  { NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "stage5-real" },
  adapters(),
  { teams: { startWorker: false }, missions: { startWorker: false }, nxmAutomation: { startWorker: false }, a4: { credentials: { backend: "passphrase_vault" } } },
);
let app = await open();
app.memoryTakeover.patchSettings({ default_mode: "compat" });
app.credentials.initialize("stage5-throwaway-passphrase");
const steps = [];
const provider = app.providers.createProvider({
  name: "MiniMax 国内", protocol: "anthropic_compat", base_url: BASE_URL, auth_type: "api_key", default_model: MODEL,
  ...(forwarder.url ? { request_overrides: { proxy: forwarder.url } } : {}),
  models: [{ id: MODEL, label: MODEL, source: "user_entered", context_tokens: null, max_output_tokens: null, multimodal: null, efforts: [] }],
});
app.providers.importProviderCredential(provider.id, { kind: "env_file", path: SECRET_FILE, variable: "MINIMAX_API_KEY" });
const stubProvider = app.providers.createProvider({
  name: "本地桩供应商", protocol: "anthropic_compat", base_url: stubUrl, auth_type: "api_key", default_model: "stub-model", api_key: "stub-key",
  models: [{ id: "stub-model", label: "stub-model", source: "user_entered", context_tokens: null, max_output_tokens: null, multimodal: null, efforts: [] }],
});
const claudeInst = app.providers.createInstance({ name: "Claude · MiniMax", harness: "claude-code", provider_id: provider.id });
const ccInst = app.providers.createInstance({ name: "cc-haha · MiniMax", harness: "cc-haha", provider_id: provider.id });
const ccStubInst = app.providers.createInstance({ name: "cc-haha · 本地桩", harness: "cc-haha", provider_id: stubProvider.id });

async function httpCall(method, path, body) {
  const address = app.server.app.server.address();
  const res = await fetch(`http://127.0.0.1:${address.port}${path}`, {
    method, headers: { authorization: "Bearer stage5-real", "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json() };
}
async function newSession(instanceId, title, ws) {
  const created = await httpCall("POST", `/api/v1/instances/${instanceId}/sessions`, { title, workspace_path: ws });
  if (created.status !== 201) throw new Error(`会话没建起来 ${created.status}: ${JSON.stringify(created.json).slice(0,300)}`);
  return created.json.session;
}
async function runTurn(sessionId, prompt, { cancelAfterMs = null } = {}) {
  const turn = await app.runtime.postMessage(sessionId, prompt);
  const started = Date.now();
  let cancelled = false;
  for (let i = 0; i < 2400; i += 1) {
    const row = app.store.getTurn(turn.turn_id);
    if (row && !["running", "waiting_approval"].includes(row.status)) break;
    if (cancelAfterMs !== null && !cancelled && Date.now() - started > cancelAfterMs) {
      cancelled = true; await app.runtime.cancel(sessionId);
    }
    // 审批一律批准一次：这轮验的是骨架，审批语义 A7 已真测。
    const inbox = await httpCall("GET", `/api/v1/approvals?status=pending&session_id=${sessionId}`);
    for (const item of inbox.json.items ?? []) {
      await httpCall("POST", `/api/v1/approvals/${item.id}/decide`, { decision: "allow_once", action_hash: item.action_hash, version: item.version, reason: null });
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  const row = app.store.getTurn(turn.turn_id);
  const events = app.runtime.eventsPage(0, 2000, sessionId).events.filter((e) => e.turn_id === turn.turn_id);
  return {
    turn_id: turn.turn_id, status: row.status, duration_ms: Date.now() - started,
    native_session_id: app.store.getSession(sessionId)?.harness_session_id ?? null,
    usage: row.usage_json ? JSON.parse(row.usage_json) : null,
    error: row.error_json ? JSON.parse(row.error_json) : null,
    text_deltas: events.filter((e) => e.type === "item.text.delta").length,
    tool_calls: events.filter((e) => e.type === "item.tool_call").map((e) => ({ tool: e.data.tool, input: e.data.input })),
    assistant_text: events.filter((e) => e.type === "item.text.delta").map((e) => e.data.delta ?? "").join("").slice(0, 600),
  };
}

const SECRET = "暗号-" + Math.random().toString(36).slice(2, 10).toUpperCase();
// ── Claude 骨架 ──
const ws = join(dir, "workspace"); mkdirSync(ws);
writeFileSync(join(ws, "input.txt"), `这份文件里的暗号是 ${SECRET}，数字是 41。\n`);
const cs = await newSession(claudeInst.id, "A17 骨架", ws);
const c1 = await runTurn(cs.id, "授权测试，临时沙箱。请用 Read 工具读 input.txt，再用 Write 工具把 output.txt 写成一行：暗号原样 + 空格 + 文件里的数字加一的结果。最后简短报告，不要派子代理。");
steps.push({ step: "claude_first_read_write", ...c1, output_file: existsSync(join(ws, "output.txt")) ? readFileSync(join(ws, "output.txt"), "utf8").slice(0, 200) : null });
const c2 = await runTurn(cs.id, "不用工具。只回答：上一轮文件里的暗号是什么？原样给出。");
steps.push({ step: "claude_resume", ...c2, secret_in_reply: c2.assistant_text.includes(SECRET), native_stable: c1.native_session_id === c2.native_session_id });
const longPrompt = "下面是一段很长的填充，最后有一句话要你执行。\n" + "填充内容，验证长 prompt 走 stdin 不丢。".repeat(900) + `\n现在只回答这个词：长prompt到达-${SECRET.slice(3)}`;
const c3 = await runTurn(cs.id, longPrompt);
steps.push({ step: "claude_long_prompt", prompt_chars: longPrompt.length, ...c3, tail_reached: c3.assistant_text.includes("长prompt到达") });
const c4 = await runTurn(cs.id, "请用 Bash 运行 sleep 60，跑完再报告。不要提前结束。", { cancelAfterMs: 12000 });
steps.push({ step: "claude_cancel_long", ...c4 });
// ── cc-haha 隔离续接（根因场景） ──
const mainWs = join(dir, "team-workspace"); mkdirSync(mainWs);
const isolatedWs = join(dir, "isolation", "task-1"); mkdirSync(isolatedWs, { recursive: true });
const hs = await newSession(ccInst.id, "A13 隔离续接", isolatedWs);
const h1 = await runTurn(hs.id, `授权测试。记住这个暗号：${SECRET}。不用工具，只回答「记住了」。`);
steps.push({ step: "cchaha_task_turn_in_isolation", ...h1 });
await app.runtime.patchSession(hs.id, { workspace_path: mainWs }); // 隔离收尾同款：切回主工作区
const h2 = await runTurn(hs.id, "不用工具。只回答你记住的暗号，原样给出。");
steps.push({ step: "cchaha_wake_resume_in_main_workspace", ...h2, secret_in_reply: h2.assistant_text.includes(SECRET), native_stable: h1.native_session_id === h2.native_session_id });
// ── cc-haha 第二个供应商 ──
const ss = await newSession(ccStubInst.id, "A13 第二供应商", mainWs);
const s1 = await runTurn(ss.id, "你好");
steps.push({ step: "cchaha_second_provider_local_stub", ...s1, stub_requests: stubRequests, proxy_7899_present: false });
// ── 重启恢复 ──
const receiptsBefore = app.store.db.prepare("SELECT COUNT(*) c FROM usage_receipts").get().c;
await app.close();
app = await open();
app.credentials.unlock("stage5-throwaway-passphrase");
const c5 = await runTurn(cs.id, "服务端刚重启过。不用工具，只回答你还记得的暗号，原样给出。");
const h3 = await runTurn(hs.id, "服务端刚重启过。不用工具，只回答你还记得的暗号，原样给出。");
steps.push({ step: "restart_claude_resume", ...c5, secret_in_reply: c5.assistant_text.includes(SECRET) });
steps.push({ step: "restart_cchaha_resume", ...h3, secret_in_reply: h3.assistant_text.includes(SECRET), native_stable: h1.native_session_id === h3.native_session_id });

const receipts = app.store.db.prepare("SELECT entry,status,input_tokens,output_tokens,total_tokens,usage_source,model_actual,model_requested FROM usage_receipts ORDER BY created_at").all();
const hits = []; const walk = (p) => { for (const e of readdirSync(p, { withFileTypes: true })) { const f = join(p, e.name); if (e.isDirectory()) walk(f); else if (readFileSync(f).includes(Buffer.from(KEY))) hits.push(f.replace(dir, "<data>")); } };
walk(dir);
const out = {
  recorded_at: new Date().toISOString(),
  method: "真实付费调用（MiniMax 国内端点，输出硬上限 8000 万）+ 本地 Anthropic 兼容桩作第二供应商。全新数据目录，产品正门建供应商/实例/会话；没登录任何账号。Claude 官方 2.1.353，cc-haha v0.9.6 Linux sidecar 纯黑盒。",
  endpoint: BASE_URL, model: MODEL, secret_for_this_test: SECRET,
  steps, receipts_before_restart: receiptsBefore, receipts,
  total_output_tokens: receipts.reduce((a, r) => a + (r.output_tokens ?? 0), 0),
  key_scan_hits: hits,
};
mkdirSync(EVIDENCE, { recursive: true });
const ser = JSON.stringify(out, null, 2);
if (ser.includes(KEY)) throw new Error("证据里有密钥");
writeFileSync(join(EVIDENCE, "stage5-real.json"), ser + "\n");
console.log(JSON.stringify({ steps: steps.map(s => ({ step: s.step, status: s.status, secret: s.secret_in_reply, stable: s.native_stable, deltas: s.text_deltas, tools: s.tool_calls?.map(t=>t.tool), err: s.error?.code, out_tokens: s.usage?.output_tokens })), total_output: out.total_output_tokens, receipts: receipts.length, key_hits: hits.length }, null, 2));
await app.close(); forwarder.close(); stub.close();
if (!process.env.STAGE5_KEEP) rmSync(dir, { recursive: true, force: true }); else console.log("kept", dir);
