#!/usr/bin/env node
/**
 * 阶段 9：Codex 产品正门真链路短会话验证（D18 / D21）。
 *
 * 规矩：
 *  - 默认只打印计划；带 --run 才真正调用 Codex。
 *  - 使用现成登录态 CODEX_HOME（默认 /home/hatch/.codex-qingning），绝不读取/打印 auth.json。
 *  - 模型严格按青柠规矩钉死为 gpt-6-luna（GPT6Luna）。
 *  - 代理凭据经产品正式通道 proxy-credential/import 导入，绝不落盘密码。
 *  - 控制在 3 轮短会话内（首轮流式+工具桥、重启后原生 resume 召回、短取消），最小化额度消耗；
 *    带 --tool-bridge-only 时只跑 1 轮短会话专门复验 tool_bridge（输出到 result-<version>.json）。
 *  - 落盘前对结果 JSON 与脱敏 NDJSON 夹具执行零泄露扫描。
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CODEX_HOME = process.env.CODEX_HOME || "/home/hatch/.codex-qingning";
const CODEX_BIN = process.env.CODEX_BIN || "/opt/hatch-image/bin/codex";
const MODEL = process.env.CODEX_MODEL || "gpt-6-luna";
const RUN = process.argv.includes("--run");
const TOOL_BRIDGE_ONLY = process.argv.includes("--tool-bridge-only");
const MAX_FIXTURE_LINES = TOOL_BRIDGE_ONLY ? 240 : 240;

const verOut = spawnSync(CODEX_BIN, ["--version"], { encoding: "utf8" }).stdout?.trim() || "unknown";
const verMatch = /(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)/.exec(verOut);
const CODEX_VERSION = verMatch?.[1] ?? verOut;
const SIBLING_HOST = join(dirname(CODEX_BIN), "codex-code-mode-host");

console.log(`Codex live plan: bin=${CODEX_BIN} version=${CODEX_VERSION} model=${MODEL} mode=${TOOL_BRIDGE_ONLY ? "tool-bridge-only" : "full"} sibling_code_mode_host=${existsSync(SIBLING_HOST)}`);
console.log(`CODEX_HOME=${CODEX_HOME} (auth.json contents are never read or logged)`);
if (!RUN) {
  console.log("Dry-run only. Pass --run to execute short sessions via the product front door.");
  process.exit(0);
}
if (!existsSync(join(CODEX_HOME, "auth.json"))) {
  console.error(`Missing auth.json in CODEX_HOME=${CODEX_HOME}`);
  process.exit(1);
}

const RAW_PROXY = process.env.HTTPS_PROXY || process.env.https_proxy || "";
const PROXY_PASS = (() => {
  try {
    const u = new URL(RAW_PROXY);
    return u.password ? decodeURIComponent(u.password) : null;
  } catch {
    return null;
  }
})();

const dir = mkdtempSync(join(tmpdir(), "nxc-codex-live-"));
const ws = join(dir, "ws-codex");
mkdirSync(ws, { recursive: true });
const NONCE = `CODEX_ECHO_${Math.floor(1000 + Math.random() * 9000)}`;
const MCP_NONCE = `CODEX_MCP_${Math.floor(1000 + Math.random() * 9000)}`;
writeFileSync(join(ws, "input.txt"), `Canary=${NONCE}\n`);

const OUT_DIR = join(ROOT, "docs/evidence/stage9-codex-live");
const OUT_FILE = process.env.CODEX_OUT_FILE || join(OUT_DIR, `result-${CODEX_VERSION}.json`);
const FIXTURE_PATH = process.env.CODEX_FIXTURE_FILE || join(ROOT, `docs/evidence/d18-fixtures/codex-${CODEX_VERSION}-conformance.ndjson`);
mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(dirname(FIXTURE_PATH), { recursive: true });
writeFileSync(FIXTURE_PATH, "");

function scrub(text) {
  let s = String(text ?? "");
  if (PROXY_PASS) s = s.replaceAll(PROXY_PASS, "<REDACTED_PROXY_PASS>");
  s = s.replaceAll(dir, "<DATA_DIR>");
  s = s.replaceAll(CODEX_HOME, "<CODEX_HOME>");
  s = s.replaceAll("/home/hatch", "<HOME>");
  s = s.replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "<REDACTED_JWT>");
  s = s.replace(/sk-[A-Za-z0-9_-]{16,}/g, "<REDACTED_KEY>");
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer <REDACTED>");
  return s;
}

const { createApp } = await import(join(ROOT, "apps/server/dist/app.js"));
const { CodexAdapter } = await import(join(ROOT, "apps/server/dist/adapters/codex.js"));
const { realSpawn } = await import(join(ROOT, "apps/server/dist/adapters/common/process.js"));

let fixtureLines = 0;
const makeTee = () => (command, spawnArgs, options) => {
  const child = realSpawn(command, spawnArgs, options);
  let buf = "";
  child.stdout?.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || fixtureLines >= MAX_FIXTURE_LINES || !trimmed.startsWith("{")) continue;
      appendFileSync(FIXTURE_PATH, scrub(trimmed) + "\n");
      fixtureLines += 1;
    }
  });
  return child;
};

const TOKEN = "codex-live-tok";
const open = () =>
  createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    [new CodexAdapter({ dataDir: dir, exePath: CODEX_BIN, codexHome: CODEX_HOME, spawnImpl: makeTee() })],
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxmAutomation: { startWorker: false },
      a4: { credentials: { backend: "passphrase_vault" } },
    },
  );

let app = await open();

async function httpCall(method, path, body) {
  const addr = app.server.app.server.address();
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json() };
}

async function runTurn(sid, prompt, { cancelAfterMs = null, timeoutMs = 120000 } = {}) {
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
      unknown_events: [],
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
    await new Promise((r) => setTimeout(r, 300));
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
    unknown_events: events.filter((e) => e.type === "adapter.unknown_event").map((e) => scrub(JSON.stringify(e.data).slice(0, 160))),
    reply: scrub(text.slice(0, 500)),
  };
}

const steps = {};
try {
  app.credentials.initialize("codex-live-throwaway-passphrase");
  app.memoryTakeover.patchSettings({ default_mode: "compat" });

  const instRes = await httpCall("POST", "/api/v1/instances", {
    name: "Stage9 · Codex live",
    harness: "codex",
    provider_id: "official:codex",
    home: { mode: "external", path: CODEX_HOME },
    defaults: { model: MODEL, permission_preset: "read_only" },
  });
  if (instRes.status !== 201) throw new Error(`Create instance failed: ${instRes.status} ${JSON.stringify(instRes.json)}`);
  const inst = instRes.json.instance;

  if (RAW_PROXY) {
    const pxRes = await httpCall("POST", `/api/v1/instances/${inst.id}/proxy-credential/import`, {
      source: { kind: "environment", variable: process.env.HTTPS_PROXY ? "HTTPS_PROXY" : "https_proxy" },
    });
    if (pxRes.status >= 400) throw new Error(`Proxy credential import failed: ${pxRes.status} ${JSON.stringify(pxRes.json)}`);
  }

  const sessRes = await httpCall("POST", `/api/v1/instances/${inst.id}/sessions`, {
    title: "Stage9 Codex Live",
    workspace_path: ws,
    model: MODEL,
  });
  if (sessRes.status !== 201) throw new Error(`Create session failed: ${sessRes.status} ${JSON.stringify(sessRes.json)}`);
  const sid = sessRes.json.session.id;

  // Step 1: 流式首轮 + 调用只读 MCP 工具桥 nexus_status_session
  if (TOOL_BRIDGE_ONLY) {
    console.log("[1/1] codex_tool_bridge (streaming + MCP nexus_status_session + usage)...");
    steps.codex_tool_bridge = await runTurn(
      sid,
      `Call the MCP tool nexus_status_session on server nexuscore with {"echo":"${MCP_NONCE}"} once. Do not run shell commands. After calling it, reply with only: OK ${MCP_NONCE}`,
      { timeoutMs: 120000 },
    );
    const s = steps.codex_tool_bridge;
    console.log(`[1/1] status=${s.status} native=${s.native_session_id} tools=${JSON.stringify(s.tool_calls)} usage=${JSON.stringify(s.usage)} dur=${s.duration_ms}ms`);
    if (s.error) console.log("[1/1] error:", JSON.stringify(s.error));
    if (s.reply) console.log("[1/1] reply:", s.reply);
  } else {
    console.log("[1/3] codex_first (streaming + MCP tool_bridge + usage)...");
    steps.codex_first = await runTurn(
      sid,
      `Remember this canary exactly: ${NONCE}. Call the MCP tool nexus_status_session on server nexuscore with {"echo":"${MCP_NONCE}"} once, then reply with only: OK ${NONCE} ${MCP_NONCE}`,
      { timeoutMs: 120000 },
    );
    console.log(`[1/3] status=${steps.codex_first.status} native=${steps.codex_first.native_session_id} tools=${JSON.stringify(steps.codex_first.tool_calls)} usage=${JSON.stringify(steps.codex_first.usage)} dur=${steps.codex_first.duration_ms}ms`);
    if (steps.codex_first.error) console.log("[1/3] error:", JSON.stringify(steps.codex_first.error));

    // Step 2: 真实关闭并重启 app（同 dataDir），再续接同一会话验证 thread/resume 与累计 usage 差值
    console.log("[2/3] restarting app then codex_resume...");
    await app.close();
    app = await open();
    app.credentials.unlock("codex-live-throwaway-passphrase");
    steps.codex_resume = await runTurn(
      sid,
      "Do not call any tool. What was the exact CODEX_ECHO_ canary from the previous turn? Reply with only that canary.",
      { timeoutMs: 90000 },
    );
    console.log(`[2/3] status=${steps.codex_resume.status} same_native=${steps.codex_resume.native_session_id === steps.codex_first.native_session_id} has_nonce=${steps.codex_resume.reply.includes(NONCE)} usage=${JSON.stringify(steps.codex_resume.usage)} dur=${steps.codex_resume.duration_ms}ms`);

    // Step 3: 短取消验证（独立短会话，3s 后取消）
    const sessCancelRes = await httpCall("POST", `/api/v1/instances/${inst.id}/sessions`, {
      title: "Stage9 Codex Cancel",
      workspace_path: ws,
      model: MODEL,
    });
    const sidCancel = sessCancelRes.json.session.id;
    console.log("[3/3] codex_cancel...");
    steps.codex_cancel = await runTurn(
      sidCancel,
      "Do not call any tool. Write out every integer from 1 to 500, one integer per line, with no skipping.",
      { cancelAfterMs: 3500, timeoutMs: 45000 },
    );
    console.log(`[3/3] status=${steps.codex_cancel.status} dur=${steps.codex_cancel.duration_ms}ms`);
  }

  const toolAudit = app.store.db
    .prepare("SELECT tool, result, transport FROM tool_bridge_audit WHERE harness = 'codex' ORDER BY ts")
    .all();
  const receipts = app.store.db
    .prepare("SELECT harness, status, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens, total_tokens, usage_source FROM usage_receipts WHERE harness = 'codex' ORDER BY created_at")
    .all();
  const secAudit = app.store.db
    .prepare("SELECT actor, action, result FROM security_audit WHERE action LIKE '%tool%' OR action LIKE '%proxy%' ORDER BY at DESC LIMIT 20")
    .all();

  const report = {
    recorded_at: new Date().toISOString(),
    executor_version: CODEX_VERSION,
    codex_bin: scrub(CODEX_BIN),
    sibling_code_mode_host: existsSync(SIBLING_HOST),
    model: MODEL,
    mode: TOOL_BRIDGE_ONLY ? "tool-bridge-only" : "full",
    codex_home_note: "external existing login (auth.json never read or logged)",
    fixture: scrub(FIXTURE_PATH.startsWith(ROOT + "/") ? FIXTURE_PATH.slice(ROOT.length + 1) : FIXTURE_PATH),
    fixture_lines: fixtureLines,
    nonces: TOOL_BRIDGE_ONLY ? { mcp: MCP_NONCE } : { resume: NONCE, mcp: MCP_NONCE },
    steps,
    checks: TOOL_BRIDGE_ONLY
      ? {
          tool_bridge_turn_succeeded: steps.codex_tool_bridge.status === "succeeded",
          tool_bridge_called: toolAudit.some((t) => t.tool === "nexus_status.session" && t.result === "ok"),
          reply_has_mcp_nonce: steps.codex_tool_bridge.reply.includes(MCP_NONCE),
          tool_event_observed: steps.codex_tool_bridge.tool_calls.some((t) => String(t).includes("nexus_status_session")),
        }
      : {
          first_succeeded: steps.codex_first.status === "succeeded",
          tool_bridge_called: toolAudit.some((t) => t.tool === "nexus_status.session" && t.result === "ok"),
          resume_succeeded: steps.codex_resume.status === "succeeded",
          resume_same_native_id: Boolean(steps.codex_first.native_session_id) && steps.codex_resume.native_session_id === steps.codex_first.native_session_id,
          resume_recalled_nonce: steps.codex_resume.reply.includes(NONCE),
          cancel_cancelled: steps.codex_cancel.status === "cancelled",
        },
    tool_bridge_audit: toolAudit,
    usage_receipts: receipts,
    security_audit_sample: secAudit,
  };

  // 落盘前脱敏并泄露扫描。
  const scrubDeep = (value) => {
    if (typeof value === "string") return scrub(value);
    if (Array.isArray(value)) return value.map(scrubDeep);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubDeep(v)]));
    }
    return value;
  };
  report.tool_bridge_audit = scrubDeep(toolAudit);
  report.usage_receipts = scrubDeep(receipts);
  report.security_audit_sample = scrubDeep(secAudit);
  const rawReport = JSON.stringify(report, null, 2);
  const rawFixture = readFileSync(FIXTURE_PATH, "utf8");
  const combined = rawReport + "\n" + rawFixture;
  const leakHits = [];
  if (PROXY_PASS && combined.includes(PROXY_PASS)) leakHits.push("PROXY_PASS");
  if (/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/.test(combined)) leakHits.push("JWT_PATTERN");
  if (/sk-[A-Za-z0-9_-]{16,}/.test(combined)) leakHits.push("SK_KEY_PATTERN");
  if (combined.includes("/home/hatch")) leakHits.push("HOME_PATH_PATTERN");
  report.key_scan_hits = leakHits;

  writeFileSync(OUT_FILE, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`Saved ${OUT_FILE} (fixture lines: ${fixtureLines}, leak hits: ${leakHits.length})`);
  console.log("checks:", JSON.stringify(report.checks));
  console.log("usage_receipts:", JSON.stringify(receipts));
  console.log("tool_bridge_audit:", JSON.stringify(toolAudit));
  if (leakHits.length > 0) {
    console.error("LEAK SCAN HIT:", leakHits);
    process.exit(1);
  }
} finally {
  await app.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
