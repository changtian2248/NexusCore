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
//   node scripts/tool-bridge/b45-team-real.mjs
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROBE_ENV = process.env.NEXUSCORE_PROBE_ENV ?? join(homedir(), "workspace/nexuscore/probe-env-a2");
const EVIDENCE = join(ROOT, "docs/evidence/b67");
const BASE_URL = "https://api.minimaxi.com/anthropic";
const MODEL = "MiniMax-M3.1-Flash";
const SECRET_FILE = join(homedir(), ".nexuscore-secrets/minimax.env");

// 密钥只为两件事进本进程：脱敏扫描的针。注入走凭据库，不走这里。
const KEY = readFileSync(SECRET_FILE, "utf8")
  .split("\n").map((l) => l.match(/^\s*(?:export\s+)?MINIMAX_API_KEY\s*=\s*(.*)\s*$/))
  .find(Boolean)?.[1].replace(/^["']|["']$/g, "");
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

// 第二家：node scripts/tool-bridge/b45-team-real.mjs cc-haha
// cc-haha 只黑盒官方二进制（官方 .deb 的 Linux sidecar），没克隆没读源码。
const HARNESS = process.argv[2] ?? "claude-code";
if (!["claude-code", "cc-haha"].includes(HARNESS)) throw new Error("这条脚本只跑有工具桥且能用 MiniMax 实例凭据的家");
const dir = mkdtempSync(join(tmpdir(), "nexuscore-b67-"));
let adapter; let binaryNote;
if (HARNESS === "claude-code") {
  const { ClaudeCodeAdapter } = await import(join(ROOT, "apps/server/dist/adapters/claude-code.js"));
  const exe = join(PROBE_ENV, "installs/claude-code/node_modules/.bin/claude");
  if (!existsSync(exe)) throw new Error(`Claude 二进制不在 ${exe}`);
  adapter = new ClaudeCodeAdapter({ dataDir: dir, homeDir: join(dir, "home"), exePath: exe, isolatedConfigDir: join(dir, "claude-config") });
  binaryNote = "Claude Code 官方二进制";
} else {
  const { CcHahaAdapter } = await import(join(ROOT, "apps/server/dist/adapters/cc-haha.js"));
  const sidecar = join(PROBE_ENV, "installs/cc-haha/opt/Claude Code Haha/resources/app.asar.unpacked/src-tauri/binaries/claude-sidecar-x86_64-unknown-linux-gnu");
  if (!existsSync(sidecar)) throw new Error(`cc-haha sidecar 不在 ${sidecar}`);
  const ccHome = join(dir, "cc-home"); mkdirSync(ccHome, { recursive: true });
  // 适配器写死了 Windows sidecar 名；Linux 官方二进制软链过去（产品缺口另记）。
  symlinkSync(sidecar, join(ccHome, "claude-sidecar-x86_64-pc-windows-msvc.exe"));
  adapter = new CcHahaAdapter({ dataDir: dir, homeDir: join(dir, "home"), ccHome, isolatedConfigDir: join(dir, "harness/cc-haha/home") });
  binaryNote = "cc-haha v0.9.6 Linux sidecar（官方 .deb，纯黑盒）";
}
const app = await createApp(
  { NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "b67-real" },
  [adapter],
  {
    teams: {}, missions: { startWorker: false },
    nxmAutomation: { startWorker: false },
    a4: { credentials: { backend: "passphrase_vault" } },
  },
);

// 全新数据目录没跑过 canary，C10 严格闸会拦；这次验的是团队语义，
// 像用户逐家放宽那样显式切兼容并写进证据，不假装严格模式跑通的。
app.memoryTakeover.patchSettings({ default_mode: "compat" });
const steps = [{ step: "takeover_mode", mode: "compat", why: "全新目录无 canary 记录；接管证据在 docs/evidence/c10-takeover/" }];
app.credentials.initialize("b67-throwaway-passphrase");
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
  name: `${HARNESS} · MiniMax`, harness: HARNESS, provider_id: provider.id, quota_pool_id: pool.id,
});
steps.push({ step: "create_instance", harness: HARNESS, home_mode: instance.home.mode, quota_pool: pool.name });

const ws = join(dir, "repo"); mkdirSync(join(ws, "src"), { recursive: true });
// 真 git 仓库 + 用户未提交的草稿：真成员只能在 worktree 里改 src。
const { spawnSync } = await import("node:child_process");
const git = (a) => spawnSync("git", a, { cwd: ws, encoding: "utf8" });
git(["init", "-q"]);
writeFileSync(join(ws, "src", "calc.js"), "export const add = (a, b) => a - b;\n");
writeFileSync(join(ws, "test.mjs"), 'import { add } from "./src/calc.js";\nif (add(2, 3) !== 5) { console.error("add(2,3) =", add(2, 3), "期望 5"); process.exit(1); }\nconsole.log("calc ok");\n');
writeFileSync(join(ws, "README.md"), "# demo\n");
git(["add", "-A"]); git(["-c","user.name=T","-c","user.email=t@local","commit","-qm","init"]);
writeFileSync(join(ws, "README.md"), "# 我还没提交的草稿，别碰\n");
// 用实例开会话走产品 HTTP 端点：未登录的官方目录不该挡住实例会话。
const address = app.server.app.server.address();
const created = await fetch(`http://127.0.0.1:${address.port}/api/v1/instances/${instance.id}/sessions`, {
  method: "POST",
  headers: { authorization: "Bearer b67-real", "content-type": "application/json" },
  body: JSON.stringify({ title: "B67 隔离验收真测", workspace_path: ws, permission_mode: "workspace" }),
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
const projectScope = binding.scopes.find((s) => s.kind === "project")?.scope_id;



// 用户面组队派活（这次验隔离和验收门，不重复 B45 的 lead 自主组队）。
const createdTeam = await app.teams.createTeam({
  name: "B67 真测队", parent_session_id: session.id,
  lead: { name: "lead", harness_id: HARNESS },
  members: [{ name: "阿甲", harness_id: HARNESS, instance_id: instance.id, permission_mode: "workspace" }, { name: "阿乙", harness_id: HARNESS, instance_id: instance.id, permission_mode: "workspace" }],
});
const team = createdTeam.team;
const byName = (n) => createdTeam.members.find((m) => m.name === n);
app.dispatch.patchPolicy(team.id, { auto_merge: true });
const taskA = app.teams.createTask(team.id, {
  title: "修 add",
  description: "src/calc.js 里的 add 写反了（a - b），改对。只改文件本身，不用跑命令——程序会自己跑验收，跑不过会把真输出打回来。改完用团队提交工具交活，constraints 写上别改 test.mjs。",
  assignee_member_id: byName("阿甲").id, writable_scope: ["src"],
  acceptance_checks: [{ kind: "command", command: "node test.mjs", label: "calc 测试" }],
});
const taskB = app.teams.createTask(team.id, {
  title: "用 add 写 use.js",
  description: "在 src/use.js 里 import calc 的 add，导出 five = add(2, 3)。前置任务的交接包在你的提示词里，不用去问任何人。只写这个文件，不用跑命令，写完用团队提交工具交活。",
  assignee_member_id: byName("阿乙").id, writable_scope: ["src"], depends_on: [taskA.id],
  acceptance_checks: [
    { kind: "command", command: "node test.mjs" },
    { kind: "artifact", path: "src/use.js", contains: "add(2, 3)" },
  ],
});
const started = Date.now();
// 脚本只扮演一个很窄的用户：验收命令本身可以批一次，其他 Bash 一律拒。
// 这样真测能走完审批收件箱，又不会把模型想跑的任意命令都放过去。
const approvalDecisions = [];
const decideApprovals = () => {
  for (const item of app.runtime.approvals.list({ status: "pending", limit: 50 })) {
    const command = String(item.detail?.command ?? "").trim();
    const exactTest = /^node test\.mjs(?:; echo "exit=\$\?")?$/.test(command);
    const decision = item.tool_name === "Bash" && exactTest ? "allow_once" : "deny";
    app.runtime.approvals.decide(item.id, {
      decision,
      action_hash: item.action_hash,
      version: item.version,
      reason: decision === "allow_once"
        ? "B67 真测：只批准任务里明写的验收命令"
        : "B67 真测不批准其他命令；请只改任务文件，程序会跑验收",
    });
    approvalDecisions.push({ tool_name: item.tool_name, command, decision });
  }
};
for (let i = 0; i < 1800; i++) {
  decideApprovals();
  const tasks = app.store.listTeamTasks(team.id);
  if (tasks.every((t) => ["succeeded", "failed", "cancelled", "review"].includes(t.status))) break;
  if (i % 20 === 0) console.log("等待", i / 2, "s", tasks.map((t) => `${t.title}:${t.status}`).join(","));
  await new Promise((r) => setTimeout(r, 500));
}
// 等 lead 的终态通知轮自然结束，证据别截断
for (let j = 0; j < 360; j++) {
  decideApprovals();
  const running = app.store.db.prepare("SELECT COUNT(*) c FROM turns WHERE status IN ('running','waiting_approval')").get().c;
  if (!running) break;
  await new Promise((r) => setTimeout(r, 500));
}
const tasks = app.store.listTeamTasks(team.id);
const members = app.store.listTeamMembers(team.id);
const isolations = tasks.flatMap((t) => app.store.listTaskIsolations(t.id));
const acceptance = app.store.db.prepare("SELECT * FROM task_acceptance_runs ORDER BY rowid").all();
const handoffs = app.store.db.prepare("SELECT id, task_id, reason, envelope_json FROM team_handoffs ORDER BY rowid").all()
  .map((h) => ({ id: h.id, task_id: h.task_id, reason: h.reason, envelope: JSON.parse(h.envelope_json) }));
const receipts = app.store.db.prepare("SELECT * FROM usage_receipts ORDER BY created_at").all();
const turns = app.store.db.prepare("SELECT id,session_id,ordinal,status,harness_session_id,started_at,ended_at FROM turns ORDER BY started_at").all();
const repoState = {
  calc: readFileSync(join(ws, "src", "calc.js"), "utf8"),
  use: existsSync(join(ws, "src", "use.js")) ? readFileSync(join(ws, "src", "use.js"), "utf8") : null,
  readme: readFileSync(join(ws, "README.md"), "utf8"),
  test_unchanged: git(["diff", "--name-only", "HEAD"]).stdout,
  status: git(["status", "--porcelain"]).stdout,
  log: git(["log", "--oneline", "-6"]).stdout,
  branches: git(["branch", "--list"]).stdout,
};
const hits = []; const walk = (p) => { for (const e of readdirSync(p, { withFileTypes: true })) { const f = join(p, e.name); if (e.isDirectory()) walk(f); else if (readFileSync(f).includes(Buffer.from(KEY))) hits.push(f.replace(dir, "<data>")); } }; walk(dir);
const ok = tasks.every((t) => t.status === "succeeded")
  && isolations.every((i) => i.mode === "worktree" && i.status === "merged")
  && acceptance.filter((r) => r.check_kind === "command").every((r) => r.status === "passed" || r.status === "failed")
  && acceptance.some((r) => r.check_kind === "command" && r.exit_code === 0)
  && repoState.readme.includes("还没提交的草稿")
  && repoState.use !== null && hits.length === 0;
const usage = receipts.map((r) => ({ entry: r.entry, status: r.status, session_id: r.session_id, input: r.input_tokens, output: r.output_tokens, model: r.model_actual ?? r.model_requested }));
const evidence = {
  recorded_at: new Date().toISOString(),
  method: "真实付费调用（青柠授权）：全新数据目录和真 git 仓库（带用户未提交草稿），" + binaryNote + " 成员在 NexusCore 建的 worktree 里改文件，程序跑 node test.mjs 判卷，过了才合并解锁下游。组队派活走用户面，lead 自主组队的证据在 b45。脚本环境无模型钥匙，结束后全目录扫过。",
  endpoint: BASE_URL, model: MODEL, harness: HARNESS, duration_ms: Date.now() - started, steps,
  team, members, tasks, isolations, acceptance_runs: acceptance, handoffs,
  messages: app.store.listTeamMessages(team.id), turns, receipts: usage,
  total_output_tokens: usage.reduce((a, r) => a + (r.output ?? 0), 0),
  approval_decisions: approvalDecisions, repo_state: repoState, key_scan_hits: hits,
  verdict: ok ? "b67_real_worktree_gate_verified_" + HARNESS : "not_verified_see_evidence",
};
mkdirSync(EVIDENCE, { recursive: true });
const ser = JSON.stringify(evidence, null, 2); if (ser.includes(KEY)) throw new Error("证据里有密钥");
writeFileSync(join(EVIDENCE, `${HARNESS}-b67-real.json`), ser + "\n");
console.log(JSON.stringify({ verdict: evidence.verdict, tasks: tasks.map((t) => ({ title: t.title, status: t.status, rework: t.rework_count, summary: t.result_summary })), isolations: isolations.map((i) => ({ mode: i.mode, status: i.status, branch: i.branch })), acceptance: acceptance.map((r) => [r.check_kind, r.status, r.exit_code]), repo: repoState, output_tokens: evidence.total_output_tokens, key_hits: hits.length }, null, 2));
await app.close(); forwarder.close(); rmSync(dir, { recursive: true, force: true }); if (!ok) process.exitCode = 2;
