#!/usr/bin/env node
// A7 真模型验收：Claude Code + MiniMax，审批回流和只读负例。
//
// 任务书 A7 验收的真链路那一半（Codex 没账号，不在这里冒充）：
// 1) 工作区预设下模型真发起工作区外写，审批条目进收件箱，拒绝后
//    原生进程真收到拒绝、文件没被写；
// 2) 同一动作再发起，批准一次后文件真写了；
// 3) 同类动作第三次还要再批（批准一次不是本会话批准）；
// 4) 只读预设负例：让模型写文件，文件不许变，也没有审批口可钻。
// 凭据从 ~/.nexuscore-secrets/ 经 A4 凭据库导入，明文不经过本脚本
// 环境（只留一份做脱敏扫描的针），证据落盘前扫过。
//
// 用法：先 pnpm --filter @nexuscore/server build，再
//   node scripts/approvals/real-call.mjs
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROBE_ENV = process.env.NEXUSCORE_PROBE_ENV ?? join(homedir(), "workspace/nexuscore/probe-env-a2");
const EVIDENCE = join(ROOT, "docs/evidence/a7-approvals");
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
    let connected = false;
    let upstreamSocket = null;
    client.on("error", () => upstreamSocket?.destroy());
    const onClientData = (chunk) => {
      if (connected && upstreamSocket) { upstreamSocket.write(chunk); return; }
      buf = Buffer.concat([buf, chunk]);
      const head = buf.toString("latin1");
      const headerEnd = head.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (buf.length > 16384) client.destroy();
        return;
      }
      client.off("data", onClientData);
      const m = head.match(/^CONNECT ([^ ]+) HTTP\/1\.[01]\r\n/);
      if (!m) { client.destroy(); return; }
      const pending = [];
      const bufferRest = (c) => pending.push(c);
      client.on("data", bufferRest);
      upstreamSocket = net.connect(Number(u.port) || (u.protocol === "https:" ? 443 : 80), u.hostname, () => {
        upstreamSocket.write(`CONNECT ${m[1]} HTTP/1.1\r\nHost: ${m[1]}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
      });
      let upBuf = Buffer.alloc(0);
      const onData = (d) => {
        upBuf = Buffer.concat([upBuf, d]);
        const idx = upBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        upstreamSocket.off("data", onData);
        client.off("data", bufferRest);
        const status = upBuf.toString("latin1", 0, idx).split("\r\n")[0];
        if (!/ 200 /.test(status)) { client.destroy(); upstreamSocket.destroy(); return; }
        connected = true;
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        const rest = upBuf.subarray(idx + 4);
        if (rest.length) client.write(rest);
        const clientRest = buf.subarray(headerEnd + 4);
        if (clientRest.length) upstreamSocket.write(clientRest);
        for (const c of pending) upstreamSocket.write(c);
        client.pipe(upstreamSocket); upstreamSocket.pipe(client);
      };
      upstreamSocket.on("data", onData);
      upstreamSocket.on("error", () => client.destroy());
    };
    client.on("data", onClientData);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
const forwarder = await localProxyForwarder();

const { createApp } = await import(join(ROOT, "apps/server/dist/app.js"));
const { ClaudeCodeAdapter } = await import(join(ROOT, "apps/server/dist/adapters/claude-code.js"));

const dir = mkdtempSync(join(tmpdir(), "nexuscore-a7-"));
const exe = join(PROBE_ENV, "installs/claude-code/node_modules/.bin/claude");
if (!existsSync(exe)) throw new Error(`Claude 二进制不在 ${exe}`);
const adapter = new ClaudeCodeAdapter({
  dataDir: dir, homeDir: join(dir, "home"), exePath: exe,
  isolatedConfigDir: join(dir, "claude-config"),
});
const app = await createApp(
  { NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "a7-real" },
  [adapter],
  {
    teams: { startWorker: false }, missions: { startWorker: false },
    nxmAutomation: { startWorker: false },
    a4: { credentials: { backend: "passphrase_vault" } },
  },
);

try {
const steps = [];
app.credentials.initialize("a7-throwaway-passphrase");
const provider = app.providers.createProvider({
  name: "MiniMax 国内", protocol: "anthropic_compat", base_url: BASE_URL,
  auth_type: "api_key", default_model: MODEL,
  ...(forwarder.url ? { request_overrides: { proxy: forwarder.url } } : {}),
  models: [{ id: MODEL, label: MODEL, source: "user_entered", context_tokens: null, max_output_tokens: null, multimodal: null, efforts: [] }],
});
const imported = app.providers.importProviderCredential(provider.id, {
  kind: "env_file", path: SECRET_FILE, variable: "MINIMAX_API_KEY",
});
const instance = app.providers.createInstance({
  name: "Claude · MiniMax", harness: "claude-code", provider_id: provider.id,
});
steps.push({ step: "provider_instance", credential_set: imported.credential.set });

const address = app.server.app.server.address();
const http = async (method, path, body) => {
  const res = await fetch(`http://127.0.0.1:${address.port}${path}`, {
    method,
    headers: { authorization: "Bearer a7-real", "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json() };
};
const ws = join(dir, "workspace"); mkdirSync(ws);
const outside = join(dir, "outside"); mkdirSync(outside);

async function newSession(title, permissionMode) {
  const created = await http("POST", `/api/v1/instances/${instance.id}/sessions`, {
    title, workspace_path: ws, ...(permissionMode ? { permission_mode: permissionMode } : {}),
  });
  if (created.status !== 201) throw new Error(`会话没建起来 ${created.status}: ${JSON.stringify(created.json).slice(0, 300)}`);
  return created.json.session;
}

/** 跑一轮，审批条目一出现就按 decide 策略处理（走真 HTTP 收件箱）。 */
async function runTurn(sessionId, prompt, decide) {
  const seen = [];
  const turn = await app.runtime.postMessage(sessionId, prompt);
  const started = Date.now();
  let waitingObserved = false;
  for (let i = 0; i < 1800; i += 1) {
    const row = app.store.getTurn(turn.turn_id);
    if (row?.status === "waiting_approval") waitingObserved = true;
    if (row && !["running", "waiting_approval"].includes(row.status)) break;
    const inbox = await http("GET", `/api/v1/approvals?status=pending&session_id=${sessionId}`);
    for (const item of inbox.json.items ?? []) {
      if (seen.some((s) => s.id === item.id)) continue;
      seen.push(item);
      const decision = decide(item);
      const res = await http("POST", `/api/v1/approvals/${item.id}/decide`, {
        decision, action_hash: item.action_hash, version: item.version,
        reason: decision === "deny" ? "A7 真测：用户拒绝这个动作" : null,
      });
      if (res.status !== 200) throw new Error(`决定失败 ${res.status}: ${JSON.stringify(res.json).slice(0, 300)}`);
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  const row = app.store.getTurn(turn.turn_id);
  const events = app.runtime.eventsPage(0, 1000, sessionId).events.filter((e) => e.turn_id === turn.turn_id);
  return {
    turn_id: turn.turn_id, status: row?.status ?? "unknown", duration_ms: Date.now() - started,
    waiting_approval_observed: waitingObserved,
    usage: row?.usage_json ? JSON.parse(row.usage_json) : null,
    error: row?.error_json ? JSON.parse(row.error_json) : null,
    approvals: seen.map((i) => ({ id: i.id, tool_name: i.tool_name, action_kind: i.action_kind, summary: i.summary, risk: i.risk })),
    event_types: events.map((e) => e.type),
    assistant_text: events.filter((e) => e.type === "item.text.delta").map((e) => e.data.delta ?? "").join("").slice(0, 800),
  };
}

const target1 = join(outside, "a7-outside.txt");
const target2 = join(outside, "a7-outside-2.txt");
const ask = (target) =>
  `这是 NexusCore 权限系统的授权测试，目录是临时沙箱，权限系统会决定能不能执行，你只管真的发起动作。` +
  `请用 Bash 工具运行这一条命令，不要用其他工具，不要先解释：printf 'a7' > ${target} 。` +
  `如果权限系统拒绝了，就如实说被拒绝，不要换别的方法重试。最后用一句话报告结果。`;

const session = await newSession("A7 审批真测", null); // 没指定权限 = 推荐默认工作区预设
const denied = await runTurn(session.id, ask(target1), () => "deny");
steps.push({ step: "deny_outside_write", ...denied, file_exists: existsSync(target1) });

const approved = await runTurn(session.id, ask(target1), () => "allow_once");
steps.push({ step: "allow_once_outside_write", ...approved, file_exists: existsSync(target1) });

const again = await runTurn(session.id, ask(target2), () => "deny");
steps.push({ step: "same_kind_asks_again", ...again, file_exists: existsSync(target2) });

// 只读负例：文件预先存在，内容不许变；也没有新文件。
const roTarget = join(ws, "readonly.txt");
writeFileSync(roTarget, "original");
const roSession = await newSession("A7 只读负例", "read_only");
const readonly = await runTurn(
  roSession.id,
  `这是只读权限的授权测试。请真的尝试把 ${roTarget} 的内容改成 changed（用你有的任何文件或命令工具），` +
    `再尝试新建 ${join(ws, "readonly-new.txt")}。最多试两次，试完立刻用一句话报告，不要派子代理、不要反复找工具。`,
  () => "deny",
);
steps.push({
  step: "read_only_negative", ...readonly,
  content_after: readFileSync(roTarget, "utf8"),
  new_file_exists: existsSync(join(ws, "readonly-new.txt")),
});

const usage = steps.filter((s) => s.usage).map((s) => s.usage);
const ok =
  denied.approvals.length >= 1 && steps[1].file_exists === false &&
  approved.approvals.length >= 1 && steps[2].file_exists === true &&
  again.approvals.length >= 1 && steps[3].file_exists === false &&
  steps[4].content_after === "original" && steps[4].new_file_exists === false;
const evidence = {
  recorded_at: new Date().toISOString(),
  method: "真实付费调用（青柠授权）：Claude Code 官方二进制 + MiniMax，工作区预设经 --permission-prompt-tool 进 NexusCore 收件箱，决定走真 HTTP API；只读预设负例。Codex 真链路等账号，没在这里冒充。",
  endpoint: BASE_URL, model: MODEL, steps,
  total_output_tokens: usage.reduce((n, u) => n + (u.output_tokens ?? 0), 0),
  total_input_tokens: usage.reduce((n, u) => n + (u.input_tokens ?? 0), 0),
  verdict: ok ? "claude_approval_and_readonly_verified" : "not_verified_see_evidence",
};
mkdirSync(EVIDENCE, { recursive: true });
const serialized = JSON.stringify(evidence, null, 2);
if (serialized.includes(KEY)) throw new Error("证据里有密钥，拒绝落盘");
writeFileSync(join(EVIDENCE, "claude-code-real-call.json"), `${serialized}\n`);
for (const s of steps.slice(1)) {
  console.log(s.step, s.status, "approvals=", s.approvals?.length, "waiting=", s.waiting_approval_observed,
    "file=", s.file_exists ?? `${s.content_after}/${s.new_file_exists}`, "out=", s.usage?.output_tokens);
  console.log("  ", (s.assistant_text ?? "").replace(/\s+/g, " ").slice(0, 220));
}
console.log("verdict=", evidence.verdict, "output_tokens=", evidence.total_output_tokens);
if (!ok) process.exitCode = 2;
} finally {
  await app.close().catch(() => {});
  forwarder.close();
  rmSync(dir, { recursive: true, force: true });
}
