#!/usr/bin/env node
// A8 真链路：真实模型真调用一次桥上的工具。
//
// 青柠 2026-12-20 给的预算：输出硬上限 8000 万 token（天花板，不是
// 目标），MiniMax 平台 + M3.1 Flash。顺序：一条最小 Anthropic 兼容
// 请求定性端点/模型 → Claude Code 经 NexusCore 运行时真会话调桥上
// 工具（状态 + 记忆写入）→ 脱敏样本进证据。每轮用量记进证据账本。
//
// 密钥纪律：只从 ~/.nexuscore-secrets/minimax.env 读进本进程环境，
// 绝不打印；录制前先拿真密钥证明脱敏器能挡住它，挡不住直接退出。
//
// 用法：先 pnpm --filter @nexuscore/server build，再
//   node scripts/tool-bridge/real-call.mjs
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRedactor } from "../probes/recorder.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROBE_ENV = process.env.NEXUSCORE_PROBE_ENV ?? join(homedir(), "workspace/nexuscore/probe-env-a2");
const EVIDENCE = join(ROOT, "docs/evidence/a8-tool-bridge");
const OUTPUT_BUDGET = 80_000_000;

function loadSecrets() {
  const path = join(homedir(), ".nexuscore-secrets/minimax.env");
  const out = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const secrets = loadSecrets();
const KEY = secrets.MINIMAX_API_KEY;
if (!KEY) throw new Error("密钥文件里没有 MINIMAX_API_KEY");
const redactor = createRedactor({ secrets: [KEY] });

// 录制前先证明脱敏器挡得住这把真密钥（显式登记 + 残留扫描）。
{
  const probe = redactor.redact(`Authorization: Bearer ${KEY} key=${KEY} {"api_key":"${KEY}"}`);
  redactor.assertClean(probe, "a8 redactor self-check");
  if (probe.includes(KEY)) throw new Error("脱敏器没挡住密钥，拒绝继续");
  console.log("脱敏器自检通过：真密钥在三种形态下都被抹掉");
}

const ledger = [];
let outputSpent = 0;
function recordUsage(step, usage) {
  const row = {
    step,
    input_tokens: usage?.input_tokens ?? null,
    output_tokens: usage?.output_tokens ?? null,
    cache_read_tokens: usage?.cache_read_input_tokens ?? usage?.cache_read_tokens ?? null,
    cache_write_tokens: usage?.cache_creation_input_tokens ?? usage?.cache_write_tokens ?? null,
    source: "real_call",
  };
  ledger.push(row);
  outputSpent += row.output_tokens ?? 0;
  if (outputSpent > OUTPUT_BUDGET) throw new Error("输出预算硬上限到了，停");
  console.log(`用量 ${step}: in=${row.input_tokens} out=${row.output_tokens} cache_read=${row.cache_read_tokens}`);
  return row;
}

// ---- 第一步：最小请求定性端点和模型（国内站优先，401 再试国际站） ----
// 密钥文件里写的是青柠的口头名（M3.1flash），服务端不认；官方 ID 是
// MiniMax-M3.1-Flash。两个都试，哪个通记哪个。
const MODEL_CANDIDATES = [secrets.MINIMAX_MODEL, "MiniMax-M3.1-Flash"].filter(
  (v, i, a) => v && a.indexOf(v) === i,
);
let MODEL = MODEL_CANDIDATES[0];
const candidates = [
  ...(secrets.MINIMAX_BASE_URL ? [secrets.MINIMAX_BASE_URL.replace(/\/$/, "")] : []),
  "https://api.minimax.cn/anthropic",
  "https://api.minimax.io/anthropic",
].filter((v, i, a) => a.indexOf(v) === i);

let baseUrl = null;
let modelEcho = null;
const endpointAttempts = [];
outer: for (const candidate of candidates) {
 for (const model of MODEL_CANDIDATES) {
  MODEL = model;
  const url = candidate.endsWith("/v1/messages") ? candidate : `${candidate}/v1/messages`;
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${KEY}`,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 16,
        messages: [{ role: "user", content: "只回两个字：收到" }],
      }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    endpointAttempts.push({ base: candidate, model, status: "network_error", detail: String(error.message).slice(0, 200) });
    console.log(candidate, "网络错误", error.message);
    break;
  }
  const body = await response.json().catch(() => ({}));
  endpointAttempts.push({
    base: candidate,
    model,
    status: response.status,
    error_type: body?.error?.type ?? body?.base_resp?.status_msg ?? null,
    model_echo: body?.model ?? null,
  });
  console.log(candidate, "HTTP", response.status, body?.model ?? body?.error?.type ?? "");
  if (response.ok) {
    baseUrl = candidate.replace(/\/v1\/messages$/, "");
    modelEcho = body.model ?? null;
    recordUsage("minimal-anthropic-request", body.usage);
    break outer;
  }
  if (response.status === 401 || response.status === 403) break; // 认证不过，换站
  // 模型名不对（400 unknown model）：同一个站换下一个候选名。
  console.log("响应形态：", redactor.redact(JSON.stringify(body)).slice(0, 300));
 }
}
if (baseUrl === null) {
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, "real-call-blocked.json"), JSON.stringify({ recorded_at: new Date().toISOString(), model: MODEL, attempts: endpointAttempts }, null, 2));
  throw new Error("端点没定性成功，形态已记进 real-call-blocked.json");
}

// ---- 第二步：Claude Code 经 NexusCore 运行时真会话 ----
// 环境白名单式注入：只设这两个变量，旧的 ANTHROPIC_* 先清干净
// （官方提醒 shell 里的旧变量优先级更高）。
for (const k of Object.keys(process.env)) if (k.startsWith("ANTHROPIC_")) delete process.env[k];
process.env.ANTHROPIC_BASE_URL = baseUrl;
process.env.ANTHROPIC_AUTH_TOKEN = KEY;
process.env.DISABLE_TELEMETRY = "1";
process.env.DISABLE_AUTOUPDATER = "1";
process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";

const { createApp } = await import(join(ROOT, "apps/server/dist/app.js"));
const { ClaudeCodeAdapter } = await import(join(ROOT, "apps/server/dist/adapters/claude-code.js"));

const dir = mkdtempSync(join(tmpdir(), "nexuscore-a8-real-"));
const exe = join(PROBE_ENV, "installs/claude-code/node_modules/.bin/claude");
if (!existsSync(exe)) throw new Error(`Claude 二进制不在 ${exe}`);
const adapter = new ClaudeCodeAdapter({
  dataDir: dir,
  homeDir: join(dir, "home"),
  exePath: exe,
  isolatedConfigDir: join(dir, "claude-config"),
});
const app = await createApp({ NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "a8-real-test" }, [adapter], {
  teams: { startWorker: false },
  missions: { startWorker: false },
  nxmAutomation: { startWorker: false },
});

const session = await app.runtime.createSession({
  harness: "claude-code",
  title: "A8 真链路验证",
  model: MODEL,
  workspace_path: dir,
});
app.memory.grantScope({ kind: "owner" }, "scope_user_default", {
  principal_kind: "session",
  principal_id: session.id,
  can_read: true,
  can_write: true,
  can_forget: true,
});

const PROMPT =
  "这是 NexusCore 工具桥的真链路验证。请依次做三件事，不要用 Bash 或文件工具：" +
  "1) 调用 nexus_status_session 工具，参数 echo 填 a8-real；" +
  "2) 调用 nexus_memory_upsert，把「A8 工具桥真链路已验证」记进 scope_user_default（type=project，标题就用这句，正文写清这是真实模型经 MCP 桥写入的验证条目，idempotency_key 填 a8-real-call-1）；" +
  "3) 用一句话报告状态工具回显了什么、记忆写入是否成功。";

const started = Date.now();
const turn = await app.runtime.postMessage(session.id, PROMPT);
for (let i = 0; i < 1200; i += 1) {
  if (app.store.getTurn(turn.turn_id)?.status !== "running") break;
  await new Promise((r) => setTimeout(r, 500));
}
const turnRow = app.store.getTurn(turn.turn_id);
const events = app.runtime.eventsPage(0, 1000, session.id).events;
const usage = turnRow.usage_json ? JSON.parse(turnRow.usage_json) : null;
if (usage) recordUsage("claude-code-tool-bridge-turn", usage);
const audit = app.toolBridge.store.listAudit({ sessionId: session.id });
const entries = app.memory.store.listAllMemoryEntries().map((e) => ({
  id: e.id,
  scope_id: e.scope_id,
  type: e.type,
  title: e.title,
  status: e.status,
}));
const toolEvents = events
  .filter((e) => e.type.includes("tool"))
  .map((e) => ({ type: e.type, data: e.data }));
const text = events
  .filter((e) => e.type === "item.text.delta")
  .map((e) => e.data.delta ?? "")
  .join("");

const evidence = {
  recorded_at: new Date().toISOString(),
  method:
    "真实付费调用（青柠 2026-12-20 授权，输出硬上限 8000 万 token）：最小 Anthropic 兼容请求定性端点，随后 Claude Code 2.1.353 经 NexusCore 运行时、受管 CLAUDE_CONFIG_DIR、--mcp-config 本轮桥真会话。密钥只进子进程环境，录制前脱敏器自检通过。",
  endpoint: { base_url: baseUrl, attempts: endpointAttempts, model_requested: MODEL, model_echo: modelEcho },
  model_name_note:
    "模型 ID 用不带 [1m] 的写法；适配器 MODEL_RE 本来也不收方括号。[1m] 是否需要见 verdict——不带能跑通就不用改适配器。",
  turn: {
    status: turnRow.status,
    duration_ms: Date.now() - started,
    error: turnRow.error_json ? JSON.parse(turnRow.error_json) : null,
    usage,
  },
  prompt: PROMPT,
  assistant_text: text.slice(0, 2000),
  tool_events: toolEvents,
  bridge_audit: audit,
  memory_entries_after: entries,
  usage_ledger: ledger,
  output_tokens_total: outputSpent,
  output_budget: OUTPUT_BUDGET,
  verdict:
    turnRow.status === "succeeded" &&
    audit.some((a) => a.tool === "nexus_memory.upsert" && a.result === "ok")
      ? "real_model_tool_call_verified"
      : "not_verified_see_turn_and_audit",
};
mkdirSync(EVIDENCE, { recursive: true });
const serialized = redactor.redact(JSON.stringify(evidence, null, 2));
redactor.assertClean(serialized, "a8 real-call evidence");
writeFileSync(join(EVIDENCE, "claude-code-real-call.json"), `${serialized}\n`);
console.log(`轮次 ${turnRow.status}，审计 ${audit.length} 行，记忆条目 ${entries.length}，verdict=${evidence.verdict}`);
console.log("助手文本：", text.slice(0, 400));
await app.close();
rmSync(dir, { recursive: true, force: true });
if (evidence.verdict !== "real_model_tool_call_verified") process.exitCode = 2;
