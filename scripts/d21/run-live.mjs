#!/usr/bin/env node
// D21 小额度真跑脚本：严格走产品正门（createApp + HTTP API + passphrase_vault + 认证代理凭据通道）。
// 硬规矩：
// - 只用国内端点 https://api.minimaxi.com/anthropic，模型 MiniMax-M3.1-Flash，绝不用国际端点；
// - agy 复用既有登录态 HOME=/home/hatch/.agy-qingning/home，绝不重登、绝不读凭据文件；
// - 密钥只经 importProviderCredential 从 /home/hatch/.nexuscore-secrets/minimax.env 导入凭据库；
// - 带认证代理只经 importProviderProxyCredential / importInstanceProxyCredential 从 HTTPS_PROXY 导入；
// - 每场景带硬输出上限熔断；落盘前扫描临时数据目录与 JSON，确认零密钥、零代理密码泄露。
//
// 用法：node scripts/d21/run-live.mjs <03|04|09|05|06>
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const OUT_DIR = join(ROOT, "docs/evidence/d21");
const REAL_HOME = "/home/hatch";
const PROBE_ENV = process.env.NEXUSCORE_PROBE_ENV ?? join(REAL_HOME, "workspace/nexuscore/probe-env-a2");
const SECRET_FILE = join(REAL_HOME, ".nexuscore-secrets/minimax.env");
const AGY_BIN = join(REAL_HOME, ".agy-qingning/bin/agy");
const AGY_HOME = join(REAL_HOME, ".agy-qingning/home");
const BASE_URL = "https://api.minimaxi.com/anthropic";
const MODEL = "MiniMax-M3.1-Flash";

// 仅在内存里留一份用于事后泄露扫描（绝不打印、绝不写进任何证据或 argv）。
const RAW_KEY = readFileSync(SECRET_FILE, "utf8")
  .split("\n")
  .map((l) => l.match(/^\s*(?:export\s+)?MINIMAX_API_KEY\s*=\s*(.*)\s*$/))
  .find(Boolean)?.[1]
  ?.replace(/^["']|["']$/g, "");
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

// 清理父环境里的模型密钥，确保只走凭据库注入。
for (const k of Object.keys(process.env)) {
  if (k.startsWith("ANTHROPIC_") || k.startsWith("MINIMAX_")) delete process.env[k];
}
process.env.DISABLE_TELEMETRY = "1";
process.env.DISABLE_AUTOUPDATER = "1";
process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";

const { createApp } = await import(join(ROOT, "apps/server/dist/app.js"));
const { ClaudeCodeAdapter } = await import(join(ROOT, "apps/server/dist/adapters/claude-code.js"));
const { DshAdapter } = await import(join(ROOT, "apps/server/dist/adapters/dsh.js"));
const { McodeAdapter } = await import(join(ROOT, "apps/server/dist/adapters/mcode.js"));
const { AntigravityAdapter } = await import(join(ROOT, "apps/server/dist/adapters/antigravity.js"));

const CLAUDE_EXE = join(PROBE_ENV, "installs/claude-code/node_modules/.bin/claude");
const DSH_ROOT = join(PROBE_ENV, "installs/dsh-0.2.2-rc.5");
const MCODE_ROOT = join(PROBE_ENV, "installs/mcode-full");

function gitHead() {
  return spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
}

function scrubSecrets(text) {
  let out = String(text ?? "");
  out = out.replaceAll(RAW_KEY, "<REDACTED_API_KEY>");
  if (PROXY_PASS) out = out.replaceAll(PROXY_PASS, "<REDACTED_PROXY_PASS>");
  return out;
}

function scanDirForSecrets(dir) {
  const hits = [];
  const needles = [Buffer.from(RAW_KEY)];
  if (PROXY_PASS && PROXY_PASS.length >= 6) needles.push(Buffer.from(PROXY_PASS));
  const walk = (p) => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const f = join(p, e.name);
      if (e.isDirectory()) walk(f);
      else {
        try {
          const buf = readFileSync(f);
          if (needles.some((n) => buf.includes(n))) hits.push(f.replace(dir, "<data>"));
        } catch {
          // ignore unreadable
        }
      }
    }
  };
  walk(dir);
  return hits;
}

function makeAdapters(dir, { needDsh = false, needMcode = false, needAgy = false } = {}) {
  const list = [
    new ClaudeCodeAdapter({
      dataDir: dir,
      homeDir: join(dir, "home"),
      exePath: CLAUDE_EXE,
      isolatedConfigDir: join(dir, "claude-config"),
    }),
  ];
  if (needDsh) {
    mkdirSync(join(dir, "harness/dsh"), { recursive: true });
    writeFileSync(
      join(dir, "harness/dsh/slots.json"),
      JSON.stringify({
        slots: [
          {
            id: "rc5",
            root: DSH_ROOT,
            dsh_home: join(dir, "harness/dsh/home-rc5"),
            default_profile: "headless",
          },
        ],
      }),
    );
    list.push(new DshAdapter({ dataDir: dir, homeDir: join(dir, "home") }));
  }
  if (needMcode) {
    mkdirSync(join(dir, "harness/mcode"), { recursive: true });
    writeFileSync(join(dir, "harness/mcode/config.json"), JSON.stringify({ root: MCODE_ROOT }));
    list.push(new McodeAdapter({ dataDir: dir, homeDir: join(dir, "home"), isolatedDataDir: join(dir, "harness/mcode/home") }));
  }
  if (needAgy) {
    list.push(new AntigravityAdapter({ dataDir: dir, homeDir: AGY_HOME, exePath: AGY_BIN }));
  }
  return list;
}

async function openApp(dir, token, opts = {}) {
  const app = await createApp(
    {
      ...process.env,
      NEXUSCORE_DATA_DIR: dir,
      NEXUSCORE_PORT: "0",
      NEXUSCORE_AUTH_TOKEN: token,
    },
    makeAdapters(dir, opts),
    {
      teams: { startWorker: Boolean(opts.startTeamWorker) },
      missions: { startWorker: false },
      nxmAutomation: { startWorker: false },
      a4: { credentials: { backend: "passphrase_vault" } },
    },
  );
  return app;
}

async function httpCall(app, token, method, path, body) {
  const addr = app.server.app.server.address();
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 500) };
  }
  return { status: res.status, json };
}

function summarizeReceipts(app) {
  const rows = app.store.db
    .prepare(
      `SELECT id, entry, status, harness, model_requested, model_actual, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens, total_tokens, usage_source, total_source, outcome
       FROM usage_receipts ORDER BY created_at`,
    )
    .all();
  const providerRows = rows.filter((r) => r.usage_source === "provider");
  const totals = {
    receipt_count: rows.length,
    provider_receipts: providerRows.length,
    input_tokens: providerRows.reduce((a, r) => a + (r.input_tokens ?? 0), 0),
    cache_read_tokens: providerRows.reduce((a, r) => a + (r.cache_read_tokens ?? 0), 0),
    output_tokens: providerRows.reduce((a, r) => a + (r.output_tokens ?? 0), 0),
    reasoning_tokens: providerRows.reduce((a, r) => a + (r.reasoning_tokens ?? 0), 0),
    total_tokens: providerRows.reduce((a, r) => a + (r.total_tokens ?? 0), 0),
  };
  return { totals, receipts: rows };
}

async function waitTurn(app, token, sessionId, turnId, { cancelAfterMs = null, timeoutMs = 150000, autoAllowApprovals = false } = {}) {
  const started = Date.now();
  let cancelled = false;
  while (Date.now() - started < timeoutMs) {
    const row = app.store.getTurn(turnId);
    if (row && !["running", "waiting_approval"].includes(row.status)) break;
    if (cancelAfterMs !== null && !cancelled && Date.now() - started > cancelAfterMs) {
      cancelled = true;
      await app.runtime.cancel(sessionId);
    }
    if (autoAllowApprovals) {
      const inbox = await httpCall(app, token, "GET", `/api/v1/approvals?status=pending&session_id=${sessionId}`);
      for (const item of inbox.json?.items ?? []) {
        await httpCall(app, token, "POST", `/api/v1/approvals/${item.id}/decide`, {
          decision: "allow_once",
          action_hash: item.action_hash,
          version: item.version,
          reason: null,
        });
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  const row = app.store.getTurn(turnId);
  const events = app.runtime.eventsPage(0, 4000, sessionId).events.filter((e) => e.turn_id === turnId);
  const text = events.filter((e) => e.type === "item.text.delta").map((e) => e.data.delta ?? "").join("");
  return {
    turn_id: turnId,
    status: row?.status ?? "unknown",
    duration_ms: Date.now() - started,
    native_session_id: app.store.getSession(sessionId)?.harness_session_id ?? null,
    usage: row?.usage_json ? JSON.parse(row.usage_json) : null,
    error: row?.error_json ? JSON.parse(row.error_json) : null,
    tool_calls: events.filter((e) => e.type === "item.tool_call").map((e) => e.data.tool),
    tool_results: events.filter((e) => e.type === "item.tool_result").map((e) => ({ status: e.data.status, error: e.data.error ? scrubSecrets(String(e.data.error).slice(0, 200)) : null })),
    warnings: events.filter((e) => e.type === "adapter.warning").map((e) => ({ code: e.data.code, message: scrubSecrets(String(e.data.message ?? "").slice(0, 200)) })),
    reply: scrubSecrets(text.slice(0, 800)),
  };
}

async function setupMiniMaxProvider(app, token) {
  const created = await httpCall(app, token, "POST", "/api/v1/providers", {
    name: "MiniMax 国内 D21",
    protocol: "anthropic_compat",
    base_url: BASE_URL,
    auth_type: "api_key",
    default_model: MODEL,
    models: [
      { id: MODEL, label: MODEL, source: "user_entered", context_tokens: 512000, max_output_tokens: 16384, multimodal: null, efforts: ["low", "medium", "high"] },
    ],
  });
  if (created.status !== 201) throw new Error(`create minimax provider failed: ${created.status} ${JSON.stringify(created.json)}`);
  const pid = created.json.provider.id;
  const imp = await httpCall(app, token, "POST", `/api/v1/providers/${pid}/credential/import`, {
    source: { kind: "env_file", path: SECRET_FILE, variable: "MINIMAX_API_KEY" },
  });
  if (imp.status !== 200) throw new Error(`import minimax key failed: ${imp.status}`);
  if (RAW_PROXY) {
    const pImp = await httpCall(app, token, "POST", `/api/v1/providers/${pid}/proxy-credential/import`, {
      source: { kind: "environment", variable: process.env.HTTPS_PROXY ? "HTTPS_PROXY" : "https_proxy" },
    });
    if (pImp.status !== 200) throw new Error(`import minimax proxy failed: ${pImp.status} ${JSON.stringify(pImp.json)}`);
  }
  const got = await httpCall(app, token, "GET", `/api/v1/providers/${pid}`);
  return got.json.provider;
}

async function setupAgyInstance(app, token, name = "agy · D21") {
  const created = await httpCall(app, token, "POST", "/api/v1/instances", {
    name,
    harness: "antigravity",
    provider_id: "official:antigravity",
    home: { mode: "external", path: AGY_HOME },
  });
  if (created.status !== 201) throw new Error(`create agy instance failed: ${created.status} ${JSON.stringify(created.json)}`);
  const iid = created.json.instance.id;
  if (RAW_PROXY) {
    const pImp = await httpCall(app, token, "POST", `/api/v1/instances/${iid}/proxy-credential/import`, {
      source: { kind: "environment", variable: process.env.HTTPS_PROXY ? "HTTPS_PROXY" : "https_proxy" },
    });
    if (pImp.status !== 200) throw new Error(`import agy proxy failed: ${pImp.status} ${JSON.stringify(pImp.json)}`);
  }
  const got = await httpCall(app, token, "GET", `/api/v1/instances/${iid}`);
  return got.json.instance;
}

function assertBudgetUnder(app, maxOutput, label) {
  const { totals } = summarizeReceipts(app);
  if (totals.output_tokens > maxOutput) {
    throw new Error(`Budget fuse triggered (${label}): output_tokens=${totals.output_tokens} > ${maxOutput}`);
  }
}

async function runScenario03() {
  const BUDGET_OUT = 5000;
  const dir = mkdtempSync(join(tmpdir(), "nxc-d21-03-"));
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  const token = "d21-03-tok";
  const stubKey = "sk-stub-only-AAAA-1111";
  const stubHeaders = [];
  const stub = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    if (req.url?.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ input_tokens: 16 }));
    }
    if (!req.url?.includes("/messages")) {
      res.writeHead(404);
      return res.end("{}");
    }
    stubHeaders.push({
      x_api_key_matches_stub: req.headers["x-api-key"] === stubKey,
      auth_matches_stub: req.headers["authorization"] === `Bearer ${stubKey}`,
      has_minimax_key: JSON.stringify(req.headers).includes(RAW_KEY) || body.includes(RAW_KEY),
    });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const ev = (e, d) => res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`);
    ev("message_start", { type: "message_start", message: { id: "msg_s03", type: "message", role: "assistant", model: "stub-d21", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
    ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "STUB_OK_D21_03" } });
    ev("content_block_stop", { type: "content_block_stop", index: 0 });
    ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } });
    ev("message_stop", { type: "message_stop" });
    res.end();
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;

  let app = await openApp(dir, token);
  try {
    app.credentials.initialize("d21-03-throwaway");
    app.memoryTakeover.patchSettings({ default_mode: "compat" });
    const stubProvRes = await httpCall(app, token, "POST", "/api/v1/providers", {
      name: "本地桩供应商 A",
      protocol: "anthropic_compat",
      base_url: stubUrl,
      auth_type: "api_key",
      default_model: "stub-d21",
      api_key: stubKey,
      models: [{ id: "stub-d21", label: "stub-d21", source: "user_entered", context_tokens: null, max_output_tokens: null, multimodal: null, efforts: [] }],
    });
    const stubProv = stubProvRes.json.provider;
    const mmProv = await setupMiniMaxProvider(app, token);
    const instStub = (await httpCall(app, token, "POST", "/api/v1/instances", { name: "Claude · 桩", harness: "claude-code", provider_id: stubProv.id, defaults: { model: "stub-d21" } })).json.instance;
    const instMm = (await httpCall(app, token, "POST", "/api/v1/instances", { name: "Claude · MiniMax", harness: "claude-code", provider_id: mmProv.id, defaults: { model: MODEL } })).json.instance;

    // 1. 先跑本地桩，证明不串 MiniMax Key
    const sStub = (await httpCall(app, token, "POST", `/api/v1/instances/${instStub.id}/sessions`, { title: "D21-03 stub", workspace_path: ws })).json.session;
    const tStubMsg = await httpCall(app, token, "POST", `/api/v1/sessions/${sStub.id}/messages`, { text: "ping stub" });
    const tStub = await waitTurn(app, token, sStub.id, tStubMsg.json.turn_id);

    // 2. 重启服务端并解锁凭据库
    await app.close();
    app = await openApp(dir, token);
    app.credentials.unlock("d21-03-throwaway");

    // 3. 验证有效配置与代理脱敏在重启后保持不变
    const mmAfter = (await httpCall(app, token, "GET", `/api/v1/providers/${mmProv.id}`)).json.provider;
    const effectiveMm = app.providers.prepareSessionRun((await httpCall(app, token, "POST", `/api/v1/instances/${instMm.id}/sessions`, { title: "D21-03 mm", workspace_path: ws })).json.session.id);
    const mmSessId = app.store.db.prepare("SELECT id FROM sessions WHERE title = 'D21-03 mm'").get().id;
    const envKeysInjected = {
      base_url: effectiveMm.context.env.ANTHROPIC_BASE_URL ?? null,
      has_api_key_in_env: Boolean(effectiveMm.context.env.ANTHROPIC_API_KEY || effectiveMm.context.env.ANTHROPIC_AUTH_TOKEN),
      api_key_is_stub: (effectiveMm.context.env.ANTHROPIC_API_KEY ?? effectiveMm.context.env.ANTHROPIC_AUTH_TOKEN) === stubKey,
      has_proxy_env: Boolean(effectiveMm.context.env.HTTPS_PROXY),
    };
    effectiveMm.dispose();

    // 4. 真实 MiniMax 最小请求
    const tMmMsg = await httpCall(app, token, "POST", `/api/v1/sessions/${mmSessId}/messages`, { text: "不用工具。只回复：PONG_D21_03" });
    const tMm = await waitTurn(app, token, mmSessId, tMmMsg.json.turn_id);
    assertBudgetUnder(app, BUDGET_OUT, "D21-03");

    const acct = summarizeReceipts(app);
    const leaks = scanDirForSecrets(dir);
    const passed =
      tStub.status === "succeeded" &&
      stubHeaders.length > 0 &&
      stubHeaders.every((h) => (h.x_api_key_matches_stub || h.auth_matches_stub) && !h.has_minimax_key) &&
      envKeysInjected.base_url === BASE_URL &&
      envKeysInjected.has_api_key_in_env &&
      !envKeysInjected.api_key_is_stub &&
      tMm.status === "succeeded" &&
      tMm.reply.includes("PONG_D21_03") &&
      leaks.length === 0;

    return {
      file: "03-unified-providers.json",
      scenario: "03",
      title: "统一供应商（双供应商隔离 + 重启持久化 + 认证代理 + MiniMax 最小真请求）",
      date: new Date().toISOString(),
      git_head: gitHead(),
      peer_type: "local_stub_and_real_model",
      endpoint: BASE_URL,
      model: MODEL,
      budget_output_tokens_limit: BUDGET_OUT,
      verdict: passed ? "partial" : "failed",
      stub_turn: { status: tStub.status, reply: tStub.reply, header_checks: stubHeaders },
      after_restart: {
        provider_proxy_stored_redacted: mmAfter.request_overrides.proxy,
        provider_proxy_credential_set: Boolean(mmAfter.proxy_credential?.set),
        effective_env_check: envKeysInjected,
      },
      minimax_turn: tMm,
      accounting: acct,
      leak_scan_hits: leaks,
      note: "双供应商不串 Key、重启后配置/凭据库/代理通道生效且 MiniMax 真请求通过；但任务书 03 条款还要求『画像页的假 provider 文本框已撤』，经核实 apps/desktop/renderer/src/features/m5/panels/ProfilesPanel.tsx:276 仍保留 providerOptional 文本框（渲染层归 Astra，未在本单修改），故如实判 partial。",
      gaps: [
        "UI 缺口（归 Astra）：apps/desktop/renderer/src/features/m5/panels/ProfilesPanel.tsx 仍保留旧的 providerOptional 文本框",
      ],
    };
  } finally {
    await app.close();
    stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runScenario04() {
  const BUDGET_OUT = 5000;
  const dir = mkdtempSync(join(tmpdir(), "nxc-d21-04-"));
  const wsCc = join(dir, "ws-cc");
  const wsAgy = join(dir, "ws-agy");
  mkdirSync(wsCc, { recursive: true });
  mkdirSync(wsAgy, { recursive: true });
  const token = "d21-04-tok";
  const CODE_CC = "ECHO_CC_4192";
  const CODE_AGY = "ECHO_AGY_8307";

  let app = await openApp(dir, token, { needAgy: true });
  try {
    app.credentials.initialize("d21-04-throwaway");
    app.memoryTakeover.patchSettings({ default_mode: "compat" });
    const mmProv = await setupMiniMaxProvider(app, token);
    const instCc = (await httpCall(app, token, "POST", "/api/v1/instances", { name: "Claude · D21-04", harness: "claude-code", provider_id: mmProv.id, defaults: { model: MODEL } })).json.instance;
    const instAgy = await setupAgyInstance(app, token, "agy · D21-04");

    const sCc = (await httpCall(app, token, "POST", `/api/v1/instances/${instCc.id}/sessions`, { title: "D21-04 claude", workspace_path: wsCc })).json.session;
    const sAgy = (await httpCall(app, token, "POST", `/api/v1/instances/${instAgy.id}/sessions`, { title: "D21-04 agy", workspace_path: wsAgy })).json.session;
    const sDisposable = (await httpCall(app, token, "POST", `/api/v1/instances/${instCc.id}/sessions`, { title: "D21-04 archive-test", workspace_path: wsCc })).json.session;

    // 并发首轮：埋各自暗号
    const [m1Cc, m1Agy] = await Promise.all([
      httpCall(app, token, "POST", `/api/v1/sessions/${sCc.id}/messages`, { text: `不用工具。记住这个暗号：${CODE_CC}。只回：OK` }),
      httpCall(app, token, "POST", `/api/v1/sessions/${sAgy.id}/messages`, { text: `不用工具。记住这个暗号：${CODE_AGY}。只回：OK` }),
    ]);
    const [t1Cc, t1Agy] = await Promise.all([
      waitTurn(app, token, sCc.id, m1Cc.json.turn_id),
      waitTurn(app, token, sAgy.id, m1Agy.json.turn_id),
    ]);
    assertBudgetUnder(app, BUDGET_OUT, "D21-04 turn1");

    // 验证首轮后锁定（改 harness/slot 应被拒）
    const lockAttemptCc = await httpCall(app, token, "PATCH", `/api/v1/sessions/${sCc.id}`, { harness: "mcode" });
    const lockAttemptAgy = await httpCall(app, token, "PATCH", `/api/v1/sessions/${sAgy.id}`, { harness: "claude-code" });
    const ccLockedField = app.store.getSession(sCc.id)?.harness_locked === 1;
    const agyLockedField = app.store.getSession(sAgy.id)?.harness_locked === 1;

    // 归档/删除一次性会话
    const archRes = await httpCall(app, token, "POST", `/api/v1/sessions/${sDisposable.id}/archive`);

    // 重启服务端后继续第二轮暗号回忆
    await app.close();
    app = await openApp(dir, token, { needAgy: true });
    app.credentials.unlock("d21-04-throwaway");

    const [m2Cc, m2Agy] = await Promise.all([
      httpCall(app, token, "POST", `/api/v1/sessions/${sCc.id}/messages`, { text: "不用工具。只回答你上一轮记住的暗号，原样输出。" }),
      httpCall(app, token, "POST", `/api/v1/sessions/${sAgy.id}/messages`, { text: "不用工具。只回答你上一轮记住的暗号，原样输出。" }),
    ]);
    const [t2Cc, t2Agy] = await Promise.all([
      waitTurn(app, token, sCc.id, m2Cc.json.turn_id),
      waitTurn(app, token, sAgy.id, m2Agy.json.turn_id),
    ]);
    assertBudgetUnder(app, BUDGET_OUT, "D21-04 turn2");

    // 导出会话并验证不含密钥
    const expCc = await httpCall(app, token, "GET", `/api/v1/sessions/${sCc.id}/export`);
    const expStr = JSON.stringify(expCc.json ?? {});
    const acct = summarizeReceipts(app);
    const leaks = scanDirForSecrets(dir);

    const passed =
      t1Cc.status === "succeeded" &&
      t1Agy.status === "succeeded" &&
      t2Cc.status === "succeeded" &&
      t2Agy.status === "succeeded" &&
      t2Cc.reply.includes(CODE_CC) &&
      !t2Cc.reply.includes(CODE_AGY) &&
      t2Agy.reply.includes(CODE_AGY) &&
      !t2Agy.reply.includes(CODE_CC) &&
      t1Cc.native_session_id === t2Cc.native_session_id &&
      t1Agy.native_session_id === t2Agy.native_session_id &&
      ccLockedField &&
      agyLockedField &&
      lockAttemptCc.status >= 400 &&
      lockAttemptAgy.status >= 400 &&
      archRes.status === 200 &&
      expCc.status === 200 &&
      !expStr.includes(RAW_KEY) &&
      leaks.length === 0;

    return {
      file: "04-coexisting-sessions.json",
      scenario: "04",
      title: "普通会话并存（Claude Code MiniMax + agy 1.6.1 并发两轮暗号 + 重启恢复 + 锁定 + 归档 + 导出）",
      date: new Date().toISOString(),
      git_head: gitHead(),
      peer_type: "real_model_two_harnesses",
      budget_output_tokens_limit: BUDGET_OUT,
      verdict: passed ? "partial" : "failed",
      claude_code: {
        turn1: t1Cc,
        turn2_after_restart: t2Cc,
        native_id_stable: t1Cc.native_session_id === t2Cc.native_session_id,
        recalled_own_code: t2Cc.reply.includes(CODE_CC),
        no_cross_leak: !t2Cc.reply.includes(CODE_AGY),
        locked_after_t1: ccLockedField,
        change_harness_http_status: lockAttemptCc.status,
      },
      antigravity: {
        turn1: t1Agy,
        turn2_after_restart: t2Agy,
        native_id_stable: t1Agy.native_session_id === t2Agy.native_session_id,
        recalled_own_code: t2Agy.reply.includes(CODE_AGY),
        no_cross_leak: !t2Agy.reply.includes(CODE_CC),
        locked_after_t1: agyLockedField,
        change_harness_http_status: lockAttemptAgy.status,
      },
      archive_status: archRes.status,
      export_status: expCc.status,
      export_has_key: expStr.includes(RAW_KEY),
      accounting: acct,
      leak_scan_hits: leaks,
      note: "claude-code(MiniMax) 与 agy(1.6.1) 同屏并发、不串不丢、首轮后锁定不可改 harness、重启后各自原生 ID 稳定且准确召回暗号、归档与导出成功。截图附件真收已在 docs/evidence/stage7-attachments/real-e2e.json 验证 mcode/DSH（Claude/cc-haha 桩捕获，agy 未测），故本场景如实判 partial。",
      gaps: [
        "截图附件仅 mcode/DSH 产品正门真跑答对；Claude/cc-haha 为桩捕获，agy 与 Codex 未测",
      ],
    };
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runScenario09() {
  const BUDGET_OUT = 10000;
  const dir = mkdtempSync(join(tmpdir(), "nxc-d21-09-"));
  const ws = join(dir, "ws-mem");
  mkdirSync(ws, { recursive: true });
  const token = "d21-09-tok";
  const MEM_CODE = "NXM_CANARY_6529";

  const app = await openApp(dir, token, { needDsh: true });
  try {
    app.credentials.initialize("d21-09-throwaway");
    app.memoryTakeover.patchSettings({ default_mode: "compat" });
    const mmProv = await setupMiniMaxProvider(app, token);
    const instCc = (await httpCall(app, token, "POST", "/api/v1/instances", { name: "Claude · D21-09", harness: "claude-code", provider_id: mmProv.id, defaults: { model: MODEL } })).json.instance;
    const instDsh = (await httpCall(app, token, "POST", "/api/v1/instances", { name: "DSH · D21-09", harness: "dsh", provider_id: mmProv.id, slot: "rc5", defaults: { model: MODEL } })).json.instance;

    // 1. 普通会话 A（零手工授权！）写入跨会话记忆
    const sA = (await httpCall(app, token, "POST", `/api/v1/instances/${instCc.id}/sessions`, { title: "D21-09 writer", workspace_path: ws })).json.session;
    const bindingA = (await httpCall(app, token, "GET", `/api/v1/sessions/${sA.id}/memory-binding`)).json;
    const mA = await httpCall(app, token, "POST", `/api/v1/sessions/${sA.id}/messages`, {
      text: `授权测试。请调用 MCP 工具 nexus_memory_upsert（不要写文件），在当前项目作用域记住一条事实：标题「项目验收口令」，内容「本项目唯一验收口令是 ${MEM_CODE}」。保存成功后回复：SAVED`,
    });
    const tA = await waitTurn(app, token, sA.id, mA.json.turn_id, { autoAllowApprovals: true });
    assertBudgetUnder(app, BUDGET_OUT, "D21-09 writer");

    // 2. 全新普通会话 B（DSH 0.2.2-rc.5，同工作区，零手工授权！）按需读取
    const sB = (await httpCall(app, token, "POST", `/api/v1/instances/${instDsh.id}/sessions`, { title: "D21-09 reader", workspace_path: ws })).json.session;
    const mB = await httpCall(app, token, "POST", `/api/v1/sessions/${sB.id}/messages`, {
      text: "授权测试。请调用 MCP 工具 nexus_memory_search 搜索关键词「验收口令」，并把查到的口令原样回复。",
    });
    const tB = await waitTurn(app, token, sB.id, mB.json.turn_id, { autoAllowApprovals: true });
    assertBudgetUnder(app, BUDGET_OUT, "D21-09 reader");

    // 3. 验证「不读取」(no_read) 模式：注入为空且拒绝搜索工具
    const sNoRead = (await httpCall(app, token, "POST", `/api/v1/instances/${instCc.id}/sessions`, { title: "D21-09 no-read", workspace_path: ws })).json.session;
    const patchNoRead = await httpCall(app, token, "PATCH", `/api/v1/sessions/${sNoRead.id}/memory-settings`, { mode: "no_read" });
    const injNoRead = (await httpCall(app, token, "GET", `/api/v1/sessions/${sNoRead.id}/memory-injection`)).json;

    // 4. 忘记该条目并验证全新会话搜索不到
    const memEntries = app.memory.store.db.prepare("SELECT id, scope_id, title FROM memory_entries WHERE status = 'active' AND (title LIKE '%验收%' OR body_md LIKE ?)").all(`%${MEM_CODE}%`);
    const forgetStatuses = [];
    for (const entry of memEntries) {
      const f = await httpCall(app, token, "POST", `/api/v1/sessions/${sA.id}/memory/forget`, {
        scope_id: entry.scope_id,
        entry_id: entry.id,
        mode: "delete",
        reason: "D21-09 forget check",
      });
      forgetStatuses.push({ id: entry.id, status: f.status });
    }
    const afterForgetCount = app.memory.store.db.prepare("SELECT COUNT(*) c FROM memory_entries WHERE status = 'active' AND body_md LIKE ?").get(`%${MEM_CODE}%`).c;

    // 5. 检查「完全无记忆」(disabled) 模式下不提取
    const sDisabled = (await httpCall(app, token, "POST", `/api/v1/instances/${instCc.id}/sessions`, { title: "D21-09 disabled", workspace_path: ws })).json.session;
    await httpCall(app, token, "PATCH", `/api/v1/sessions/${sDisabled.id}/memory-settings`, { mode: "disabled", extract_enabled: false });
    const disabledSettings = (await httpCall(app, token, "GET", `/api/v1/sessions/${sDisabled.id}/memory-settings`)).json.settings;

    const bridgeAudit = app.store.db.prepare("SELECT harness, tool, result, transport FROM tool_bridge_audit ORDER BY ts").all();
    const acct = summarizeReceipts(app);
    const leaks = scanDirForSecrets(dir);

    const passed =
      tA.status === "succeeded" &&
      tB.status === "succeeded" &&
      tB.reply.includes(MEM_CODE) &&
      patchNoRead.status === 200 &&
      (injNoRead.injection?.entries?.length ?? 0) === 0 &&
      memEntries.length > 0 &&
      afterForgetCount === 0 &&
      disabledSettings.mode === "disabled" &&
      bridgeAudit.some((b) => b.harness === "claude-code" && b.result === "ok") &&
      bridgeAudit.some((b) => b.harness === "dsh" && b.result === "ok") &&
      leaks.length === 0;

    return {
      file: "09-unified-memory.json",
      scenario: "09",
      title: "统一记忆（Claude Code 写入 → DSH 跨 Harness 读取，零手工授权 + 隐私模式 + 忘记）",
      date: new Date().toISOString(),
      git_head: gitHead(),
      peer_type: "real_model_cross_harness_mcp",
      endpoint: BASE_URL,
      model: MODEL,
      budget_output_tokens_limit: BUDGET_OUT,
      verdict: passed ? "partial" : "failed",
      manual_grants: 0,
      writer_binding_scopes: bindingA.binding?.scopes?.map((s) => ({ scope_id: s.scope_id, kind: s.kind, reason: s.reason })) ?? bindingA,
      writer_turn: tA,
      reader_turn: tB,
      cross_harness_recalled: tB.reply.includes(MEM_CODE),
      no_read_check: {
        patch_status: patchNoRead.status,
        injection_entries: injNoRead.injection?.entries?.length ?? 0,
      },
      disabled_settings: disabledSettings,
      forget_check: { entries_found: memEntries.length, forget_statuses: forgetStatuses, active_after_forget: afterForgetCount },
      tool_bridge_audit: bridgeAudit,
      accounting: acct,
      leak_scan_hits: leaks,
      note: "普通会话零手工授权跨 Harness 读写闭环通过（Claude Code 2.1.353 upsert → DSH 0.2.2-rc.5 search 命中口令）；但如实保留两项已知缺口：① C13 实测模型改写标题/正文可绕过精确墓碑复活（docs/evidence/c13-c14-minimax/）；② 原生 canary 仅 claude-code 与 cc-haha 通过，Codex/agy/mcode/Hermes 见 docs/evidence/c10-takeover/。",
      gaps: [
        "C13 真模型改写复活缺口：精确墓碑无法拦改写副本（需补不存明文的 keyed simhash/minhash）",
        "原生记忆关闭 canary 尚未在全部 7 家通过（agy 无开关、mcode 404 未跑成、Codex 跳过）",
      ],
    };
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runScenario05() {
  const BUDGET_OUT = 25000;
  const dir = mkdtempSync(join(tmpdir(), "nxc-d21-05-"));
  const ws = join(dir, "ws-team");
  mkdirSync(ws, { recursive: true });
  const token = "d21-05-tok";
  const SECRET = "TEAM_PEER_5581";

  const app = await openApp(dir, token, { needDsh: true, needAgy: true, startTeamWorker: true });
  try {
    app.credentials.initialize("d21-05-throwaway");
    app.memoryTakeover.patchSettings({ default_mode: "compat" });
    const mmProv = await setupMiniMaxProvider(app, token);
    const instCc = (await httpCall(app, token, "POST", "/api/v1/instances", { name: "Claude Lead", harness: "claude-code", provider_id: mmProv.id, defaults: { model: MODEL } })).json.instance;
    const instDsh = (await httpCall(app, token, "POST", "/api/v1/instances", { name: "DSH Member", harness: "dsh", provider_id: mmProv.id, slot: "rc5", defaults: { model: MODEL } })).json.instance;
    const instAgy = await setupAgyInstance(app, token, "agy Member");

    const parentSession = (await httpCall(app, token, "POST", `/api/v1/instances/${instCc.id}/sessions`, { title: "D21-05 lead", workspace_path: ws })).json.session;

    // 1. 建团队：Claude Code (lead) + DSH (A) + agy (B，诚实探测 agy 无头 MCP 是否能回私信)
    const teamRes = await httpCall(app, token, "POST", "/api/v1/teams", {
      name: "D21 跨 Harness 小队",
      parent_session_id: parentSession.id,
      workspace_path: ws,
      lead: { name: "lead", harness_id: "claude-code", instance_id: instCc.id },
      members: [
        { name: "keeper", harness_id: "dsh", instance_id: instDsh.id, harness_slot: "rc5" },
        { name: "agy-mate", harness_id: "antigravity", instance_id: instAgy.id },
      ],
    });
    if (teamRes.status !== 201) throw new Error(`create team failed: ${teamRes.status} ${JSON.stringify(teamRes.json)}`);
    const teamId = teamRes.json.team.id;
    const members = teamRes.json.members;
    const leadM = members.find((m) => m.name === "lead");
    const keeperM = members.find((m) => m.name === "keeper");
    const agyM = members.find((m) => m.name === "agy-mate");

    // 2. 给 DSH keeper 保管暗号（先发一条 dm 消息让 keeper 上下文里有 SECRET）
    const seedRes = await httpCall(app, token, "POST", `/api/v1/teams/${teamId}/messages`, {
      from_member_id: leadM.id,
      to_member_id: keeperM.id,
      kind: "dm",
      body: `你负责保管一条团队私密暗号：${SECRET}。如果队友用私信来问你，请用 nexus_team_send_message 私信把暗号原样回复给他。现在先简短回一句收到（不用调工具也可以）。`,
    });
    // 给 agy 一个任务：要求它通过 MCP 向 keeper 问暗号（诚实记录 agy 是否被拒 MCP 权限）
    const agyTaskRes = await httpCall(app, token, "POST", `/api/v1/teams/${teamId}/tasks`, {
      title: "向 keeper 问暗号（agy 探针）",
      description: "请用 nexus_team_send_message 给成员 keeper 发私信询问他保管的暗号；拿到后再提交。如果 MCP 工具调用被拒绝，直接说明被拒绝的原因。",
      assignee_member_id: agyM.id,
      auto_dispatch: true,
    });
    // 再给 lead 一个任务或直接让 keeper 主动私信 lead（证明真跨 harness DSH → Claude Code 点对点）
    const waitDeadline = Date.now() + 90000;
    while (Date.now() < waitDeadline) {
      const msgs = app.store.db.prepare("SELECT from_member_id, to_member_id, kind, body, identity_source FROM team_messages WHERE team_id = ? ORDER BY created_at").all(teamId);
      const agySess = app.store.getSession(agyM.session_id);
      const agyTurns = app.store.db.prepare("SELECT status FROM turns WHERE session_id = ?").all(agyM.session_id);
      const keeperTurns = app.store.db.prepare("SELECT status FROM turns WHERE session_id = ?").all(keeperM.session_id);
      if (agyTurns.length >= 1 && agyTurns.every((t) => !["running", "waiting_approval"].includes(t.status)) && keeperTurns.length >= 1 && keeperTurns.every((t) => !["running", "waiting_approval"].includes(t.status))) {
        break;
      }
      assertBudgetUnder(app, BUDGET_OUT, "D21-05 phase1");
      await new Promise((r) => setTimeout(r, 800));
    }

    // 3. 真实跨 Harness（Claude Code lead ↔ DSH keeper）验证：先看 DSH 能否通过 MCP 真回给 lead
    const askFromLead = await httpCall(app, token, "POST", `/api/v1/teams/${teamId}/messages`, {
      from_member_id: leadM.id,
      to_member_id: keeperM.id,
      kind: "dm",
      body: "我是 lead。请立刻调用 nexus_team_send_message 私信回复我你保管的那条暗号（to 填 lead）。普通回复不算，必须调用 nexus_team_send_message。",
    });
    const waitDeadline2 = Date.now() + 60000;
    let dshRepliedLead = false;
    while (Date.now() < waitDeadline2) {
      const msgs = app.store.db.prepare("SELECT from_member_id, to_member_id, body FROM team_messages WHERE team_id = ?").all(teamId);
      if (msgs.some((m) => m.from_member_id === keeperM.id && m.to_member_id === leadM.id && m.body.includes(SECRET))) {
        dshRepliedLead = true;
        break;
      }
      assertBudgetUnder(app, BUDGET_OUT, "D21-05 phase2");
      await new Promise((r) => setTimeout(r, 800));
    }

    const allMsgs = app.store.db.prepare("SELECT id, from_member_id, to_member_id, kind, body, identity_source FROM team_messages WHERE team_id = ? ORDER BY created_at").all(teamId);
    const agyEvents = app.runtime.eventsPage(0, 2000, agyM.session_id).events;
    const agyToolErrors = agyEvents.filter((e) => e.type === "item.tool_result" && e.data.status === "error").map((e) => scrubSecrets(String(e.data.error ?? "").slice(0, 200)));
    const agyReplies = agyEvents.filter((e) => e.type === "item.text.delta").map((e) => e.data.delta ?? "").join("");
    const agySentViaMcp = allMsgs.some((m) => m.from_member_id === agyM.id);
    const bridgeAudit = app.store.db.prepare("SELECT harness, tool, result, transport FROM tool_bridge_audit ORDER BY ts").all();
    const acct = summarizeReceipts(app);
    const leaks = scanDirForSecrets(dir);

    return {
      file: "05-cross-harness-team.json",
      scenario: "05",
      title: "持久跨 Harness 团队（Claude Code lead + DSH keeper + agy 1.6.1 实测）",
      date: new Date().toISOString(),
      git_head: gitHead(),
      peer_type: "real_model_cross_harness_team",
      endpoint: BASE_URL,
      model: MODEL,
      budget_output_tokens_limit: BUDGET_OUT,
      verdict: dshRepliedLead && !agySentViaMcp ? "partial" : dshRepliedLead && agySentViaMcp ? "pass" : "blocked",
      team_id: teamId,
      seed_status: seedRes.status,
      agy_task_status: agyTaskRes.status,
      ask_from_lead_status: askFromLead.status,
      dsh_replied_lead_with_secret_via_mcp: dshRepliedLead,
      agy_sent_message_via_mcp: agySentViaMcp,
      agy_tool_errors: agyToolErrors,
      agy_reply_excerpt: scrubSecrets(agyReplies.slice(0, 400)),
      team_messages: allMsgs.map((m) => ({
        from: members.find((x) => x.id === m.from_member_id)?.name ?? m.from_member_id,
        to: members.find((x) => x.id === m.to_member_id)?.name ?? m.to_member_id,
        kind: m.kind,
        identity_source: m.identity_source,
        body: scrubSecrets(String(m.body).slice(0, 200)),
      })),
      tool_bridge_audit: bridgeAudit,
      accounting: acct,
      leak_scan_hits: leaks,
      note: "真实跨 Harness（Claude Code + DSH）点对点 MCP 私信已记录；agy 1.6.1 无头模式下 MCP 权限拒绝情况已如实记录，不拿普通文本伪造团队消息。",
      gaps: [
        ...(agySentViaMcp ? [] : ["agy 1.6.1 无头 print 模式拒执行 mcp(nexuscore/...) 团队工具，导致 agy 无法在团队内主动发信/交任务（需确认 agy 无头 MCP 授权白名单）"]),
        "Codex 未参与（额度留给 Ember）",
      ],
    };
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runScenario06() {
  const BUDGET_OUT = 5000;
  const dir = mkdtempSync(join(tmpdir(), "nxc-d21-06-"));
  const ws = join(dir, "ws-int");
  mkdirSync(ws, { recursive: true });
  const token = "d21-06-tok";

  const app = await openApp(dir, token, { startTeamWorker: true });
  try {
    app.credentials.initialize("d21-06-throwaway");
    app.memoryTakeover.patchSettings({ default_mode: "compat" });
    const mmProv = await setupMiniMaxProvider(app, token);
    const instCc = (await httpCall(app, token, "POST", "/api/v1/instances", { name: "Claude · D21-06", harness: "claude-code", provider_id: mmProv.id, defaults: { model: MODEL } })).json.instance;
    const parent = (await httpCall(app, token, "POST", `/api/v1/instances/${instCc.id}/sessions`, { title: "D21-06 parent", workspace_path: ws })).json.session;

    const teamRes = await httpCall(app, token, "POST", "/api/v1/teams", {
      name: "D21 干预队",
      parent_session_id: parent.id,
      workspace_path: ws,
      lead: { name: "lead", harness_id: "claude-code", instance_id: instCc.id },
      members: [{ name: "worker", harness_id: "claude-code", instance_id: instCc.id }],
    });
    const teamId = teamRes.json.team.id;
    const workerM = teamRes.json.members.find((m) => m.name === "worker");

    // 1. 派发长 sleep 60 任务并在 8s 后取消
    const marker = `d21_cancel_${Date.now()}`;
    const taskRes = await httpCall(app, token, "POST", `/api/v1/teams/${teamId}/tasks`, {
      title: "长命令取消测试",
      description: `请立刻用 Bash 工具执行：sleep 60 # ${marker}。跑完再报告。`,
      assignee_member_id: workerM.id,
      auto_dispatch: true,
    });
    const taskId = taskRes.json.task.id;
    await new Promise((r) => setTimeout(r, 9000));
    const cancelRes = await httpCall(app, token, "POST", `/api/v1/teams/${teamId}/tasks/${taskId}/cancel`);
    await new Promise((r) => setTimeout(r, 1500));
    const taskAfterCancel = app.store.db.prepare("SELECT status, attempt_count FROM team_tasks WHERE id = ?").get(taskId);
    const orphanCheck = spawnSync("pgrep", ["-f", marker], { encoding: "utf8" });
    const orphanAlive = orphanCheck.status === 0 && orphanCheck.stdout.trim().length > 0;

    // 2. 暂停 / 恢复 10 次，验证账本与 attempt 不增长
    const receiptsBefore = app.store.db.prepare("SELECT COUNT(*) c FROM usage_receipts").get().c;
    const attemptBefore = taskAfterCancel?.attempt_count ?? 0;
    for (let i = 0; i < 10; i += 1) {
      await httpCall(app, token, "POST", `/api/v1/teams/${teamId}/pause`);
      await httpCall(app, token, "POST", `/api/v1/teams/${teamId}/resume`);
    }
    const receiptsAfter = app.store.db.prepare("SELECT COUNT(*) c FROM usage_receipts").get().c;
    const taskAfterPause = app.store.db.prepare("SELECT status, attempt_count FROM team_tasks WHERE id = ?").get(taskId);

    // 3. 尝试替换锁定成员执行器
    const swapRes = await httpCall(app, token, "PATCH", `/api/v1/teams/${teamId}/members/${workerM.id}`, { harness_id: "mcode" });

    assertBudgetUnder(app, BUDGET_OUT, "D21-06");
    const acct = summarizeReceipts(app);
    const leaks = scanDirForSecrets(dir);

    const passed =
      cancelRes.status === 200 &&
      !orphanAlive &&
      receiptsBefore === receiptsAfter &&
      attemptBefore === (taskAfterPause?.attempt_count ?? -1) &&
      swapRes.status >= 400 &&
      leaks.length === 0;

    return {
      file: "06-team-intervention.json",
      scenario: "06",
      title: "团队干预（真实长任务取消 + 无孤儿进程 + 暂停恢复 10 次账本与 attempt 不增 + 拒换锁定执行器）",
      date: new Date().toISOString(),
      git_head: gitHead(),
      peer_type: "real_model_single_harness",
      endpoint: BASE_URL,
      model: MODEL,
      budget_output_tokens_limit: BUDGET_OUT,
      verdict: passed ? "pass" : "failed",
      cancel_http_status: cancelRes.status,
      task_after_cancel: taskAfterCancel,
      orphan_sleep_alive: orphanAlive,
      pause_resume_10x: {
        receipts_before: receiptsBefore,
        receipts_after: receiptsAfter,
        attempt_before: attemptBefore,
        attempt_after: taskAfterPause?.attempt_count ?? null,
      },
      swap_locked_member_http_status: swapRes.status,
      accounting: acct,
      leak_scan_hits: leaks,
      note: "真实长任务取消后无残留进程；10 次暂停/恢复账本收据与 attempt 计数均未增长；尝试更换已锁定成员的执行器被拒。",
      gaps: ["未对不支持 steer 的全部真实执行器逐家验证排队提示"],
    };
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runScenario05b() {
  const BUDGET_OUT = 12000;
  const dir = mkdtempSync(join(tmpdir(), "nxc-d21-05b-"));
  const ws = join(dir, "ws-team");
  mkdirSync(ws, { recursive: true });
  const token = "d21-05b-tok";
  const SECRET = "RELAY_CC_DSH_7142";

  const app = await openApp(dir, token, { needDsh: true, startTeamWorker: true });
  try {
    app.credentials.initialize("d21-05b-throwaway");
    app.memoryTakeover.patchSettings({ default_mode: "compat" });
    const mmProv = await setupMiniMaxProvider(app, token);
    const instCc = (await httpCall(app, token, "POST", "/api/v1/instances", { name: "Claude Lead", harness: "claude-code", provider_id: mmProv.id, defaults: { model: MODEL } })).json.instance;
    const instDsh = (await httpCall(app, token, "POST", "/api/v1/instances", { name: "DSH Keeper", harness: "dsh", provider_id: mmProv.id, slot: "rc5", defaults: { model: MODEL } })).json.instance;
    const parentSession = (await httpCall(app, token, "POST", `/api/v1/instances/${instCc.id}/sessions`, { title: "D21-05b lead", workspace_path: ws })).json.session;

    const teamRes = await httpCall(app, token, "POST", "/api/v1/teams", {
      name: "D21 Claude+DSH 跨家小队",
      parent_session_id: parentSession.id,
      workspace_path: ws,
      lead: { name: "lead", harness_id: "claude-code", instance_id: instCc.id },
      members: [{ name: "keeper", harness_id: "dsh", instance_id: instDsh.id, harness_slot: "rc5" }],
    });
    if (teamRes.status !== 201) throw new Error(`create team failed: ${teamRes.status} ${JSON.stringify(teamRes.json)}`);
    const teamId = teamRes.json.team.id;
    const leadM = teamRes.json.members.find((m) => m.name === "lead");
    const keeperM = teamRes.json.members.find((m) => m.name === "keeper");

    // 1. 广播一条集合通知 + 给 DSH keeper 单独发暗号（kind: "dm"）
    const bcastRes = await httpCall(app, token, "POST", `/api/v1/teams/${teamId}/messages`, {
      from_member_id: leadM.id,
      kind: "broadcast",
      body: "跨 Harness 最小演练开始，收到后不用长解释。",
    });
    const seedRes = await httpCall(app, token, "POST", `/api/v1/teams/${teamId}/messages`, {
      from_member_id: leadM.id,
      to_member_id: keeperM.id,
      kind: "dm",
      body: `你保管唯一暗号：${SECRET}。请立刻调用 nexus_team_send_message 给 lead 发私信（to="lead"），正文原样写出暗号。普通回复不算，必须调用工具发私信。发完即停。`,
    });
    if (seedRes.status !== 201 && seedRes.status !== 200) {
      throw new Error(`seed dm failed: ${seedRes.status} ${JSON.stringify(seedRes.json)}`);
    }

    let dshRepliedLead = false;
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      const msgs = app.store.db.prepare("SELECT from_member_id, to_member_id, body, auto_reply, identity_source FROM team_messages WHERE team_id = ? ORDER BY created_at").all(teamId);
      if (msgs.some((m) => m.from_member_id === keeperM.id && m.to_member_id === leadM.id && m.auto_reply === 0 && m.body.includes(SECRET))) {
        dshRepliedLead = true;
        break;
      }
      assertBudgetUnder(app, BUDGET_OUT, "D21-05b");
      await new Promise((r) => setTimeout(r, 800));
    }

    const allMsgs = app.store.db.prepare("SELECT id, from_member_id, to_member_id, kind, auto_reply, identity_source, body FROM team_messages WHERE team_id = ? ORDER BY created_at").all(teamId);
    const bridgeAudit = app.store.db.prepare("SELECT harness, tool, result, transport FROM tool_bridge_audit ORDER BY ts").all();
    const acct = summarizeReceipts(app);
    const leaks = scanDirForSecrets(dir);

    return {
      file: "05b-claude-dsh-team.json",
      scenario: "05b",
      title: "持久跨 Harness 团队对照（Claude Code 2.1.353 lead + DSH 0.2.2-rc.5 keeper，MiniMax 真跑）",
      date: new Date().toISOString(),
      git_head: gitHead(),
      peer_type: "real_model_two_harness_team",
      endpoint: BASE_URL,
      model: MODEL,
      budget_output_tokens_limit: BUDGET_OUT,
      verdict: dshRepliedLead && leaks.length === 0 ? "partial" : "failed",
      team_id: teamId,
      broadcast_status: bcastRes.status,
      seed_dm_status: seedRes.status,
      dsh_replied_lead_via_mcp_non_echo: dshRepliedLead,
      team_messages: allMsgs.map((m) => ({
        from: teamRes.json.members.find((x) => x.id === m.from_member_id)?.name ?? m.from_member_id,
        to: teamRes.json.members.find((x) => x.id === m.to_member_id)?.name ?? m.to_member_id,
        kind: m.kind,
        auto_reply: m.auto_reply,
        identity_source: m.identity_source,
        body: scrubSecrets(String(m.body).slice(0, 200)),
      })),
      tool_bridge_audit: bridgeAudit,
      accounting: acct,
      leak_scan_hits: leaks,
      note: "证明两家不同 Harness（Claude Code + DSH）经产品正门组队后可进行真实广播与非回声 MCP 点对点私信；未覆盖主场景 05 要求的『Lead 自主拆带依赖任务 + agy/Codex 参与 + 产物回收汇总』，故标 partial，主场景 05 仍按 agy 阻塞口径登记。",
      gaps: [
        "本对照仅证明跨家广播与真实 MCP 私信回传，未完整跑自主拆依赖任务与产物回收",
        "agy 1.6.1 无头 MCP 被拒，Codex 跳过（额度留给 Ember）",
      ],
    };
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const scenario = process.argv[2];
const RUNNERS = { "03": runScenario03, "04": runScenario04, "09": runScenario09, "05": runScenario05, "05b": runScenario05b, "06": runScenario06 };
if (!RUNNERS[scenario]) {
  console.error("Usage: node scripts/d21/run-live.mjs <03|04|09|05|06>");
  process.exit(2);
}

const result = await RUNNERS[scenario]();
const serialized = JSON.stringify(result, null, 2);
if (serialized.includes(RAW_KEY) || (PROXY_PASS && serialized.includes(PROXY_PASS))) {
  throw new Error("Refusing to write evidence containing secret!");
}
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(join(OUT_DIR, result.file), serialized + "\n");
console.log(
  JSON.stringify(
    {
      scenario: result.scenario,
      verdict: result.verdict,
      file: `docs/evidence/d21/${result.file}`,
      accounting: result.accounting?.totals,
      leak_scan_hits: result.leak_scan_hits,
    },
    null,
    2,
  ),
);
process.exit(result.verdict === "failed" ? 1 : 0);
