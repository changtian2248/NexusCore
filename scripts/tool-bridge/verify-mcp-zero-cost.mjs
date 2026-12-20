#!/usr/bin/env node
// A8 零成本验证：官方二进制真的连上 NexusCore 工具桥了吗？
//
// 做法（和 A2 一样不花一分钱）：真起一轮工具桥，把适配器会用的
// --mcp-config 原样递给官方 Claude Code / cc-haha 二进制，API 指向
// 本机 mock 401。二进制在撞 401 之前会先连 MCP server、握手、拉工具
// 清单，system/init 事件里有 mcp_servers 状态和完整工具名——那就是
// 「协议握手 + 清单对齐」的真实证据。
//
// 这不是模型真调用：mock 只回 401，没有任何模型生成工具调用。
// 模型真调一次记忆工具那步等预算（real-call.mjs 已经写好）。
//
// 用法：先 pnpm --filter @nexuscore/server build，再
//   node scripts/tool-bridge/verify-mcp-zero-cost.mjs [--probe-env <A2 隔离安装目录>]
// 证据写到 docs/evidence/a8-tool-bridge/（脱敏：不含 capability、不含真实路径用户名）。
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const probeEnvArg = process.argv.indexOf("--probe-env");
const PROBE_ENV =
  probeEnvArg >= 0
    ? process.argv[probeEnvArg + 1]
    : (process.env.NEXUSCORE_PROBE_ENV ?? join(homedir(), "workspace/nexuscore/probe-env-a2"));
const EVIDENCE = join(ROOT, "docs/evidence/a8-tool-bridge");

const { Store } = await import(join(ROOT, "apps/server/dist/db.js"));
const { MemoryService } = await import(join(ROOT, "apps/server/dist/memory/service.js"));
const { ToolBridgeService } = await import(join(ROOT, "apps/server/dist/tool-bridge/service.js"));

// 本机 401 mock：录 CLI 连 MCP 之后处理认证失败的形状，不冒充厂商响应。
const mock401 = createServer((req, res) => {
  req.resume();
  res.writeHead(401, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      type: "error",
      error: { type: "authentication_error", message: "invalid x-api-key (a8 probe mock)" },
    }),
  );
});
await new Promise((r) => mock401.listen(0, "127.0.0.1", r));
const MOCK = `http://127.0.0.1:${mock401.address().port}`;

function makeBridge() {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-a8-verify-"));
  const store = new Store(dir);
  const memory = new MemoryService({ dataDir: dir });
  const bridge = new ToolBridgeService(store, { dataDir: dir, memory: () => memory });
  const now = new Date().toISOString();
  const session = {
    id: "a8-verify-session",
    title: "A8 验证会话",
    harness: "claude-code",
    harness_locked: 0,
    harness_session_id: null,
    harness_slot: null,
    harness_profile: null,
    model: null,
    effort: null,
    permission_mode: null,
    workspace_path: null,
    status: "idle",
    adapter_protocol_version: 1,
    created_at: now,
    updated_at: now,
    mission_id: null,
  };
  store.insertSession(session);
  memory.grantScope({ kind: "owner" }, "scope_user_default", {
    principal_kind: "session",
    principal_id: session.id,
    can_read: true,
    can_write: true,
    can_forget: true,
  });
  return { dir, store, memory, bridge, session };
}

function runBinary(command, args, env, cwd, timeoutMs = 90_000) {
  return new Promise((resolveRun) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (c) => {
      stdout += c;
      // init 到手证据就齐了；401 会重试很多次，没必要陪它耗完。
      if (stdout.includes('"subtype":"init"')) {
        setTimeout(() => child.kill("SIGTERM"), 1500);
      }
    });
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolveRun({ stdout, stderr: `${stderr}\nspawn error: ${error.message}`, code: null });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ stdout, stderr, code });
    });
  });
}

function parseInit(stdout) {
  for (const line of stdout.split("\n")) {
    try {
      const obj = JSON.parse(line);
      if (obj.type === "system" && obj.subtype === "init") return obj;
    } catch {
      // 非 JSON 行跳过。
    }
  }
  return null;
}

function eventTypes(stdout) {
  const types = [];
  for (const line of stdout.split("\n")) {
    try {
      const obj = JSON.parse(line);
      types.push([obj.type, obj.subtype].filter(Boolean).join("/"));
    } catch {
      // 跳过。
    }
  }
  return types;
}

const FAKE_KEY = "sk-ant-fakeprobe-a8-0123456789";
const results = [];

async function verify(name, command, prefixArgs, extraArgs, versionNote) {
  if (!existsSync(command)) {
    results.push({ harness: name, status: "blocked", reason: `二进制不在 ${command}（A2 隔离安装没了？）` });
    console.log(`${name}: BLOCKED 二进制不在`);
    return;
  }
  const ctx = makeBridge();
  const channel = await ctx.bridge.prepareTurn(ctx.session, "a8-verify-turn", "mcp_stdio");
  const work = join(ctx.dir, "work");
  const home = join(ctx.dir, "home");
  mkdirSync(work, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(work, "settings.json"), JSON.stringify({ model: "probe-model" }));
  writeFileSync(join(work, "system.txt"), "# NexusMemory 验证\n本轮工具由 nexuscore MCP 提供。\n");
  const allowed = channel.handle.tools.map((t) => `mcp__nexuscore__${t.replaceAll(".", "_")}`).join(",");
  const args = [
    ...prefixArgs,
    "-p",
    "ping",
    "--verbose",
    "--output-format",
    "stream-json",
    ...extraArgs(work),
    "--mcp-config",
    channel.handle.mcp_config_file,
    "--strict-mcp-config",
    "--allowedTools",
    allowed,
  ];
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    CLAUDE_CONFIG_DIR: join(ctx.dir, "claude-config"),
    ANTHROPIC_API_KEY: FAKE_KEY,
    ANTHROPIC_BASE_URL: MOCK,
    DISABLE_TELEMETRY: "1",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DO_NOT_TRACK: "1",
  };
  mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  const started = Date.now();
  const { stdout, stderr, code } = await runBinary(command, args, env, work);
  const init = parseInit(stdout);
  const mcpTools = (init?.tools ?? []).filter((t) => t.startsWith("mcp__nexuscore__"));
  const audit = ctx.bridge.store.listAudit({ sessionId: ctx.session.id });
  await channel.close();
  const expected = channel.handle.tools.map((t) => `mcp__nexuscore__${t.replaceAll(".", "_")}`);
  const ok =
    init !== null &&
    expected.every((t) => mcpTools.includes(t)) &&
    (init.mcp_servers ?? []).some((s) => s.name === "nexuscore");
  const evidence = {
    harness: name,
    version_note: versionNote,
    recorded_at: new Date().toISOString(),
    method:
      "官方二进制 + 适配器同形 argv（--mcp-config 本轮桥/--strict-mcp-config/--allowedTools 清单内工具）+ 本机 mock 401。没有真实模型调用，mock 只回认证失败。",
    exit_code: code,
    duration_ms: Date.now() - started,
    expected_tools: expected,
    init_mcp_servers: init?.mcp_servers ?? null,
    init_mcp_server_errors: init?.mcp_server_errors ?? null,
    init_nexuscore_tools: mcpTools,
    init_permission_mode: init?.permissionMode ?? null,
    event_types: eventTypes(stdout),
    bridge_audit_rows: audit.length,
    stderr_tail: stderr.slice(-500).replaceAll(FAKE_KEY, "<fake-key>").replaceAll(ctx.dir, "<TMP>"),
    verdict: ok ? "mcp_handshake_and_tool_list_verified" : "not_verified",
  };
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, `${name}-mcp-init.json`), `${JSON.stringify(evidence, null, 2)}\n`);
  results.push({ harness: name, status: evidence.verdict, tools: mcpTools });
  console.log(
    `${name}: ${evidence.verdict} servers=${JSON.stringify(evidence.init_mcp_servers)} tools=${mcpTools.length}/${expected.length} exit=${code}`,
  );
  ctx.store.close();
  ctx.memory.close();
  rmSync(ctx.dir, { recursive: true, force: true });
}

await verify(
  "claude-code",
  join(PROBE_ENV, "installs/claude-code/node_modules/.bin/claude"),
  [],
  (work) => ["--append-system-prompt-file", join(work, "system.txt")],
  "Claude Code 2.1.353（A2 隔离安装，官方 npm 包）",
);

const ccBinaries = join(
  PROBE_ENV,
  "installs/cc-haha/opt/Claude Code Haha/resources/app.asar.unpacked/src-tauri/binaries",
);
await verify(
  "cc-haha",
  join(ccBinaries, "claude-sidecar-x86_64-unknown-linux-gnu"),
  ["cli", "--app-root", ccBinaries],
  (work) => ["--model", "probe-model", "--settings", join(work, "settings.json")],
  "cc-haha v0.9.6 Linux x64 sidecar（官方 Releases .deb，纯黑盒：没克隆没读源码）",
);

mock401.close();
console.log(JSON.stringify(results, null, 2));
