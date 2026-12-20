// A2 零成本探针驱动：逐家跑「当前适配器要驱动的那条命令」在失败形态下的
// 真实形状。只测无凭据 / 假凭据 / 坏参数 / 坏目录 / 被杀 / 超时 / stdout
// 提前关闭，绝不做付费模型调用（假 key 的请求会在服务端被拒，零成本；
// 这正是要录的 401 形态）。
//
// 隔离：每个场景一个全新 HOME + 数据目录 + 工作目录，env 从白名单重建
// （不继承宿主凭据变量）。每个场景前后都跑受保护路径快照守卫，脏了就
// 在证据里标 guard.clean=false 并让整批以非零码退出。
//
// 用法：
//   A2_PROBE_BASE=/path/to/probe-env node scripts/probes/run-a2-probes.mjs [harness...]
// 安装布局见 docs/evidence/a2-probes/README.md。版本命令只对本脚本自己
// 隔离安装的工具跑，绝不对用户真实目录里的工具跑 --version。
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { hostname } from "node:os";
import { recordProbe, startRecording } from "./recorder.mjs";
import { defaultProtectedPaths, diffSnapshots, takeSnapshot } from "./snapshot-guard.mjs";

const BASE = process.env.A2_PROBE_BASE;
if (!BASE) { console.error("必须设 A2_PROBE_BASE（隔离安装根目录）"); process.exit(1); }
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = process.env.A2_EVIDENCE_DIR ?? join(REPO, "docs/evidence/a2-probes/2026-12-20");
const NODE = process.execPath;
const PROMPT = "Reply with exactly: probe-ok";
const FAKE = {
  anthropic: "sk-ant-fakeprobe0123456789abcdefghij",
  openai: "sk-fakeprobe0123456789abcdefghijklmnop",
  deepseek: "sk-fakeprobe0123456789abcdefghij",
  minimax: "fakeprobe-minimax-key-0123456789",
  google: "AIzaFakeProbe0123456789abcdefghijklm",
};
const ALL_SECRETS = Object.values(FAKE);
// 本地 401 mock：真厂商端点在这台云机上未必可达（Claude 假 key 实测是
// api_retry error=unknown、error_status=null 的网络形态）。把 base URL 指到
// 本机 mock、由 mock 回标准 401，录到的是 CLI 自己处理 401 的真实形状；
// 证据 note 里标清服务端是 mock，不冒充厂商响应。请求头不记录。
const mock401 = createServer((req, res) => {
  req.resume();
  const anthropic = (req.url ?? "").includes("messages");
  res.writeHead(401, { "content-type": "application/json" });
  res.end(JSON.stringify(anthropic
    ? { type: "error", error: { type: "authentication_error", message: "invalid x-api-key (a2 probe mock)" } }
    : { error: { message: "Incorrect API key provided (a2 probe mock)", type: "invalid_request_error", code: "invalid_api_key" } }));
});
await new Promise((r) => mock401.listen(0, "127.0.0.1", r));
const MOCK = `http://127.0.0.1:${mock401.address().port}`;
const protectedPaths = defaultProtectedPaths();
let guardDirty = false;

function scenarioDirs(harness, scenario) {
  const root = join(BASE, "runs", harness, scenario);
  rmSync(root, { recursive: true, force: true });
  const dirs = { root, home: join(root, "home"), work: join(root, "work"), data: join(root, "data"), tmp: join(root, "tmp") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  // 适配器 spawn 前会建受管目录（codex 还硬性要求 CODEX_HOME 已存在），探针照做。
  for (const n of ["claude", "codex", "dsh", "minimax", "hermes"]) mkdirSync(join(dirs.data, n), { recursive: true });
  return dirs;
}

function cleanEnv(dirs, extra = {}) {
  return {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: dirs.home,
    TMPDIR: dirs.tmp,
    LANG: "C.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
    XDG_CONFIG_HOME: join(dirs.home, ".config"),
    XDG_DATA_HOME: join(dirs.home, ".local/share"),
    XDG_CACHE_HOME: join(dirs.home, ".cache"),
    XDG_STATE_HOME: join(dirs.home, ".local/state"),
    ...extra,
  };
}

const pathMapFor = (dirs) => [
  [dirs.home, "<PROBE_HOME>"], [dirs.work, "<WORK>"], [dirs.data, "<DATA>"],
  [dirs.tmp, "<TMP>"], [join(BASE, "installs"), "<INSTALLS>"], [BASE, "<PROBE_BASE>"],
  [REPO, "<REPO>"], [NODE, "<NODE>"], [hostname(), "<HOST>"],
];

async function run(harness, scenario, { note, command, args, envExtra = {}, cwd, stdin = null, timeoutMs = 45_000, stdinMode, killAfterMs = null, closeStdoutAfterMs = null, driver = null, setup = null, version }) {
  const dirs = scenarioDirs(harness, scenario);
  if (setup) setup(dirs);
  const env = cleanEnv(dirs, typeof envExtra === "function" ? envExtra(dirs) : envExtra);
  const spec = {
    command: typeof command === "function" ? command(dirs) : command,
    args: typeof args === "function" ? args(dirs) : args,
    env, cwd: cwd ? cwd(dirs) : dirs.work, timeoutMs, stdinMode,
    killAfterMs, closeStdoutAfterMs, secrets: ALL_SECRETS, pathMap: pathMapFor(dirs),
  };
  const before = takeSnapshot(protectedPaths);
  let evidence;
  const meta = { harness, scenario, harness_version: version ?? null, note: note ?? null, recorded_at: new Date().toISOString(), platform: `${process.platform}-${process.arch}`, node: process.version };
  if (driver) {
    const s = startRecording(spec);
    await driver(s, dirs);
    evidence = await s.finish(meta);
  } else {
    evidence = await recordProbe({ ...spec, stdin: typeof stdin === "function" ? stdin(dirs) : stdin, meta });
  }
  const guard = diffSnapshots(before, takeSnapshot(protectedPaths));
  evidence.snapshot_guard = { clean: guard.clean, changes: guard.changes.map((c) => ({ ...c, path: c.path.replace(/\/(?:home|Users)\/[^/]+/, "/home/<user>") })) };
  if (!guard.clean) guardDirty = true;
  const file = join(OUT, harness, `${scenario}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(evidence, null, 2) + "\n");
  const e = evidence.exit;
  console.log(`${harness}/${scenario}: code=${e.code} signal=${e.signal} spawn=${e.spawn_error?.code ?? "-"} timeout=${e.timed_out} ${evidence.timing.duration_ms}ms out=${evidence.stdout.bytes}B err=${evidence.stderr.bytes}B guard=${guard.clean ? "clean" : "DIRTY"}`);
  return evidence;
}

// 各家的「未安装 / 坏目录」是同一条适配器命令的 spawn 失败形态，统一生成。
const spawnFailures = (harness, version, command, args, opts = {}) => [
  [harness, "not-installed", { version, note: "适配器命令指向不存在的可执行文件", command: join(BASE, "installs", harness, "definitely-not-installed"), args, timeoutMs: 10_000, ...opts }],
  [harness, "bad-cwd", { version, note: "可执行文件存在，但 cwd 不存在。Node spawn 两者同为 ENOENT，适配器必须自己先查 cwd 才能分类", command, args, cwd: (d) => join(d.root, "no-such-dir"), timeoutMs: 10_000, ...opts }],
];

const SUITES = {};

// ---------------- claude-code ----------------
{
  const bin = join(BASE, "installs/claude-code/node_modules/@anthropic-ai/claude-code/bin/claude.exe");
  const version = "@anthropic-ai/claude-code@2.1.353 (npm, native binary)";
  const env = (d) => ({ CLAUDE_CONFIG_DIR: join(d.data, "claude"), DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
  // claude-code.ts logicalArgs：-p <prompt> --verbose --output-format stream-json --include-partial-messages [...]
  const adapter = (prompt = PROMPT, extra = []) => ["-p", prompt, "--verbose", "--output-format", "stream-json", "--include-partial-messages", ...extra];
  const base = { version, command: bin, envExtra: env, stdinMode: "ignore" };
  SUITES["claude-code"] = [
    ...spawnFailures("claude-code", version, bin, adapter(), { envExtra: env, stdinMode: "ignore" }),
    ["claude-code", "version", { ...base, note: "隔离安装自己的 --version（用户真实目录禁止）", args: ["--version"], timeoutMs: 20_000 }],
    ["claude-code", "help", { ...base, args: ["--help"], timeoutMs: 20_000 }],
    ["claude-code", "no-credentials", { ...base, note: "适配器原样 argv，隔离 CLAUDE_CONFIG_DIR，无任何凭据", args: adapter() }],
    ["claude-code", "fake-key", { ...base, note: "ANTHROPIC_API_KEY=假 key；服务端拒绝，零成本", args: adapter(), envExtra: (d) => ({ ...env(d), ANTHROPIC_API_KEY: FAKE.anthropic }), timeoutMs: 30_000 }],
    ["claude-code", "fake-key-mock-401", { ...base, note: "假 key + ANTHROPIC_BASE_URL=本机 mock（mock 回标准 401 authentication_error）。录 CLI 处理 401 的形状，服务端不是 Anthropic", args: adapter(), envExtra: (d) => ({ ...env(d), ANTHROPIC_API_KEY: FAKE.anthropic, ANTHROPIC_BASE_URL: MOCK }), timeoutMs: 60_000 }],
    ["claude-code", "effort-auto", { ...base, note: "重点核：--effort auto 是不是官方取值（适配器 EFFORTS 从 cc-haha 手册借的列表）", args: adapter(PROMPT, ["--effort", "auto"]) }],
    ["claude-code", "effort-bogus", { ...base, note: "对照组：明显非法的 effort 看校验长什么样", args: adapter(PROMPT, ["--effort", "bogus-value"]) }],
    ["claude-code", "effort-high", { ...base, note: "对照组：合法 effort 应走到无凭据那一步", args: adapter(PROMPT, ["--effort", "high"]) }],
    ["claude-code", "at-file-missing", { ...base, note: "重点核：-p @不存在的文件。展开 @ 就该报文件错误；不展开就和普通 prompt 一样走到认证", args: (d) => adapter(`@${join(d.work, "no-such-prompt.txt")}`) }],
    ["claude-code", "at-file-present", { ...base, note: "适配器长 prompt / .cmd 路径的 @文件形态", args: (d) => adapter(`@${join(d.work, "prompt.txt")}`), setup: (d) => writeFileSync(join(d.work, "prompt.txt"), PROMPT) }],
    ["claude-code", "bad-flag", { ...base, args: ["-p", PROMPT, "--definitely-not-a-flag"], timeoutMs: 20_000 }],
    ["claude-code", "bad-permission-mode", { ...base, args: adapter(PROMPT, ["--permission-mode", "bogus"]), timeoutMs: 20_000 }],
    ["claude-code", "permission-mode-default", { ...base, note: "适配器 PERMISSION_MODES 含 default，但坏值报错列的是 acceptEdits/auto/bypassPermissions/manual/dontAsk/plan", args: adapter(PROMPT, ["--permission-mode", "default"]), timeoutMs: 30_000 }],
    ["claude-code", "bad-output-format", { ...base, args: ["-p", PROMPT, "--output-format", "bogus"], timeoutMs: 20_000 }],
    ["claude-code", "resume-unknown", { ...base, note: "续接不存在的会话 id", args: adapter(PROMPT, ["--resume", "11111111-2222-4333-8444-555555555555"]) }],
    ["claude-code", "killed", { ...base, note: "假 key 运行中被 SIGKILL", args: adapter(), envExtra: (d) => ({ ...env(d), ANTHROPIC_API_KEY: FAKE.anthropic }), killAfterMs: 700, timeoutMs: 30_000 }],
    ["claude-code", "stdout-closed-early", { ...base, args: ["--help"], closeStdoutAfterMs: 30, timeoutMs: 20_000 }],
  ];
}

// ---------------- codex ----------------
{
  const js = join(BASE, "installs/codex/node_modules/@openai/codex/bin/codex.js");
  const version = "@openai/codex@0.179.0 (npm, linux-x64 native via codex.js)";
  const env = (d) => ({ CODEX_HOME: join(d.data, "codex") });
  const base = { version, command: NODE, envExtra: env };
  // codex.ts：app-server JSON-RPC。initialize -> initialized -> thread/start -> turn/start，字段照抄适配器。
  const rpcDriver = ({ turn = true, badMethod = false, malformed = false } = {}) => async (s, d) => {
    const send = (o) => s.send(JSON.stringify(o) + "\n");
    if (malformed) { s.send("this is not json\n"); await new Promise((r) => setTimeout(r, 1500)); s.closeStdin(); return; }
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "nexuscore", title: "NexusCore", version: "0.1" }, capabilities: {} } });
    await s.waitForStdout(/"id":1/, 10_000);
    send({ method: "initialized", params: {} });
    if (badMethod) { send({ id: 2, method: "definitely/notAMethod", params: {} }); await s.waitForStdout(/"id":2/, 10_000); s.closeStdin(); return; }
    send({ id: 2, method: "thread/start", params: { cwd: d.work, sandbox: "workspace-write", approvalPolicy: "never" } });
    const text = await s.waitForStdout(/"id":2/, 15_000);
    let threadId = null;
    for (const line of text.split("\n")) {
      try { const m = JSON.parse(line); if (m.id === 2) threadId = m.result?.thread?.id ?? m.result?.threadId ?? null; } catch {}
    }
    if (turn && threadId) {
      send({ id: 3, method: "turn/start", params: { threadId, input: [{ type: "text", text: PROMPT }], cwd: d.work } });
      // 等终局通知或超时由录制器兜底；无凭据时通常很快有 error 通知。
      await s.waitForStdout(/turn\/completed|"method":"error"|turn\/failed|account\/login|auth/i, 45_000);
      await new Promise((r) => setTimeout(r, 800));
    }
    s.closeStdin();
  };
  SUITES["codex"] = [
    ...spawnFailures("codex", version, NODE, [js, "app-server"], { envExtra: env }),
    ["codex", "version", { ...base, args: [js, "--version"], timeoutMs: 20_000 }],
    ["codex", "help", { ...base, args: [js, "--help"], timeoutMs: 20_000 }],
    ["codex", "app-server-help", { ...base, args: [js, "app-server", "--help"], timeoutMs: 20_000 }],
    ["codex", "login-status", { ...base, note: "无凭据时官方登录态探测命令的形态", args: [js, "login", "status"], timeoutMs: 20_000 }],
    ["codex", "no-credentials", { ...base, note: "适配器原样 JSON-RPC：initialize/thread-start/turn-start，隔离 CODEX_HOME 无凭据", args: [js, "app-server"], driver: rpcDriver(), timeoutMs: 60_000 }],
    ["codex", "fake-key", { ...base, note: "OPENAI_API_KEY=假 key 走同一条 RPC", args: [js, "app-server"], envExtra: (d) => ({ ...env(d), OPENAI_API_KEY: FAKE.openai }), driver: rpcDriver(), timeoutMs: 90_000 }],
    ["codex", "fake-key-mock-401", { ...base, note: "OPENAI_API_KEY=假 key + OPENAI_BASE_URL=本机 mock 401，看 app-server 吃不吃这两个变量", args: [js, "app-server"], envExtra: (d) => ({ ...env(d), OPENAI_API_KEY: FAKE.openai, OPENAI_BASE_URL: `${MOCK}/v1` }), driver: rpcDriver(), timeoutMs: 60_000 }],
    ["codex", "rpc-unknown-method", { ...base, args: [js, "app-server"], driver: rpcDriver({ badMethod: true }), timeoutMs: 30_000 }],
    ["codex", "rpc-malformed-json", { ...base, args: [js, "app-server"], driver: rpcDriver({ malformed: true }), timeoutMs: 30_000 }],
    ["codex", "rpc-thread-resume-unknown", { ...base, args: [js, "app-server"], timeoutMs: 30_000, driver: async (s) => {
      const send = (o) => s.send(JSON.stringify(o) + "\n");
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "nexuscore", title: "NexusCore", version: "0.1" }, capabilities: {} } });
      await s.waitForStdout(/"id":1/, 10_000);
      send({ method: "initialized", params: {} });
      send({ id: 2, method: "thread/resume", params: { threadId: "11111111-2222-4333-8444-555555555555", sandbox: "workspace-write", approvalPolicy: "never" } });
      await s.waitForStdout(/"id":2/, 15_000);
      s.closeStdin();
    } }],
    ["codex", "codex-home-missing", { ...base, note: "CODEX_HOME 指向不存在的目录：app-server 直接 Error 退出码 1，stdout 空。适配器 mkdir 是必需的不是礼貌", args: [js, "app-server"], envExtra: (d) => ({ CODEX_HOME: join(d.data, "nope") }), timeoutMs: 20_000 }],
    ["codex", "bad-flag", { ...base, args: [js, "app-server", "--definitely-not-a-flag"], timeoutMs: 20_000 }],
    ["codex", "exec-no-credentials", { ...base, note: "对照：codex exec --json --skip-git-repo-check（不加后者在非 git 目录直接拒，首轮探针实测）", args: [js, "exec", "--json", "--skip-git-repo-check", PROMPT], stdinMode: "ignore", timeoutMs: 60_000 }],
    ["codex", "killed-idle", { ...base, note: "app-server 空闲时被 SIGKILL", args: [js, "app-server"], killAfterMs: 1200, timeoutMs: 20_000, driver: async (s) => { s.send(JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "nexuscore", title: "NexusCore", version: "0.1" }, capabilities: {} } }) + "\n"); await s.exited; } }],
    ["codex", "stdout-closed-early", { ...base, args: [js, "app-server"], closeStdoutAfterMs: 400, timeoutMs: 8_000, driver: async (s) => { s.send(JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "nexuscore", title: "NexusCore", version: "0.1" }, capabilities: {} } }) + "\n"); await s.exited; } }],
  ];
}

// ---------------- dsh（三版） ----------------
for (const v of ["0.1.7-rc.2", "0.2.2-rc.5", "0.3.0-rc.4"]) {
  const name = `dsh-${v}`;
  const bin = join(BASE, `installs/dsh-${v}/node_modules/@deepseek-ai/dsh/lib/bin.js`);
  const version = `@deepseek-ai/dsh@${v} (npm --ignore-scripts)`;
  const env = (d) => ({ DSH_HOME: join(d.data, "dsh") });
  const base = { version, command: NODE, envExtra: env };
  // dsh.ts：node <bin.js> --profile <p> --json [--session-id] [--permission-mode] - ，prompt 走 stdin
  const adapter = (extra = []) => [bin, "--profile", "headless", "--json", ...extra, "-"];
  SUITES[name] = [
    ...spawnFailures(name, version, NODE, adapter(), { envExtra: env }),
    [name, "version", { ...base, args: [bin, "--version"], timeoutMs: 30_000 }],
    [name, "headless-help", { ...base, args: [bin, "--profile", "headless", "--help"], timeoutMs: 180_000 }],
    [name, "no-credentials", { ...base, note: "适配器原样 argv + stdin prompt，隔离 DSH_HOME，无 DEEPSEEK_API_KEY", args: adapter(), stdin: PROMPT, timeoutMs: 90_000 }],
    [name, "fake-key", { ...base, note: "DEEPSEEK_API_KEY=假 key", args: adapter(), stdin: PROMPT, envExtra: (d) => ({ ...env(d), DEEPSEEK_API_KEY: FAKE.deepseek }), timeoutMs: 120_000 }],
    [name, "permission-mode", { ...base, note: "重点核：--permission-mode 哪版起被接受、预设名 workspace-write 认不认", args: adapter(["--permission-mode", "workspace-write"]), stdin: PROMPT, timeoutMs: 90_000 }],
    [name, "permission-mode-bogus", { ...base, args: adapter(["--permission-mode", "bogus-preset"]), stdin: PROMPT, timeoutMs: 90_000 }],
    [name, "model-flag", { ...base, note: "重点核：静态结论说没有 --model，真实进程怎么拒", args: [bin, "--profile", "headless", "--json", "--model", "deepseek-chat", "-"], stdin: PROMPT, timeoutMs: 180_000 }],
    [name, "bad-flag", { ...base, args: [bin, "--profile", "headless", "--definitely-not-a-flag"], timeoutMs: 180_000 }],
    [name, "session-id-unknown", { ...base, note: "续接未知会话", args: adapter(["--session-id", "session-does-not-exist"]), stdin: PROMPT, timeoutMs: 90_000 }],
    [name, "empty-stdin", { ...base, note: "stdin 立刻 EOF、无 prompt", args: adapter(), stdin: "", timeoutMs: 60_000 }],
    [name, "killed", { ...base, args: adapter(), stdin: PROMPT, envExtra: (d) => ({ ...env(d), DEEPSEEK_API_KEY: FAKE.deepseek }), killAfterMs: 1500, timeoutMs: 30_000 }],
  ];
}

// ---------------- mcode ----------------
{
  const cli = join(BASE, "installs/mcode-full/node_modules/@minimax-ai/code/cli.js");
  const cliIgnoreScripts = join(BASE, "installs/mcode/node_modules/@minimax-ai/code/cli.js");
  const version = "@minimax-ai/code@0.8.9 (npm, scripts on; ignore-scripts variant probed separately)";
  const env = (d) => ({ MINIMAX_DATA_DIR: join(d.data, "minimax") });
  const base = { version, command: NODE, envExtra: env };
  // mcode.ts：exec --input - --input-format json --output-format stream-json --permission smart [--session][--effort][--model] --cwd <cwd>
  const adapter = (extra = []) => (d) => [cli, "exec", "--input", "-", "--input-format", "json", "--output-format", "stream-json", "--permission", "smart", ...extra, "--cwd", d.work];
  const stdinJson = JSON.stringify({ prompt: PROMPT });
  SUITES["mcode"] = [
    ...spawnFailures("mcode", version, NODE, adapter(), { envExtra: env }),
    ["mcode", "version", { ...base, args: [cli, "--version"], timeoutMs: 30_000 }],
    ["mcode", "help", { ...base, args: [cli, "--help"], timeoutMs: 30_000 }],
    ["mcode", "exec-help", { ...base, args: [cli, "exec", "--help"], timeoutMs: 30_000 }],
    ["mcode", "no-credentials", { ...base, note: "适配器原样 argv（不带 --model），隔离 MINIMAX_DATA_DIR 无 auth.json", args: adapter(), stdin: stdinJson, timeoutMs: 90_000 }],
    ["mcode", "model-flag", { ...base, note: "重点核：UI 默认会传的 --model 是否被 exec 接受（mcode.ts:441 自标待真测）", args: adapter(["--model", "minimax/MiniMax-M2"]), stdin: stdinJson, timeoutMs: 90_000 }],
    ["mcode", "fake-key", { ...base, note: "MCODE_PROVIDER_API_KEY=假 key（README 的 BYOK 变量）", args: adapter(), stdin: stdinJson, envExtra: (d) => ({ ...env(d), MCODE_PROVIDER_API_KEY: FAKE.minimax }), timeoutMs: 90_000 }],
    ["mcode", "bad-flag", { ...base, args: [cli, "exec", "--definitely-not-a-flag"], timeoutMs: 30_000 }],
    ["mcode", "bad-output-format", { ...base, args: (d) => [cli, "exec", "--input", "-", "--output-format", "bogus", "--cwd", d.work], stdin: PROMPT, timeoutMs: 30_000 }],
    ["mcode", "permission-ask", { ...base, note: "静态结论：exec 里 --permission ask 直接抛错", args: (d) => [cli, "exec", "--input", "-", "--input-format", "json", "--output-format", "stream-json", "--permission", "ask", "--cwd", d.work], stdin: stdinJson, timeoutMs: 30_000 }],
    ["mcode", "bad-input-json", { ...base, args: adapter(), stdin: '{"nope":1}', timeoutMs: 30_000 }],
    ["mcode", "session-unknown", { ...base, args: adapter(["--session", "session-does-not-exist"]), stdin: stdinJson, timeoutMs: 90_000 }],
    ["mcode", "effort-bogus", { ...base, args: adapter(["--effort", "bogus-value"]), stdin: stdinJson, timeoutMs: 90_000 }],
    ["mcode", "ignore-scripts-install", { ...base, note: "A11 重点：--ignore-scripts 装出的包 exec 能不能跑（better-sqlite3 原生绑定）", args: (d) => [cliIgnoreScripts, "exec", "--input", "-", "--input-format", "json", "--output-format", "stream-json", "--permission", "smart", "--cwd", d.work], stdin: stdinJson, timeoutMs: 60_000 }],
    ["mcode", "killed", { ...base, args: adapter(), stdin: stdinJson, killAfterMs: 900, timeoutMs: 30_000 }],
    ["mcode", "stdout-closed-early", { ...base, args: [cli, "--help"], closeStdoutAfterMs: 30, timeoutMs: 30_000 }],
  ];
}

// ---------------- antigravity ----------------
{
  const bin = join(BASE, "installs/antigravity/agy");
  const version = "agy 1.6.1 (antigravity.google/cli/install.sh --dir)";
  const base = { version, command: bin, stdinMode: "ignore" };
  // antigravity.ts：--output-format stream-json --mode <m> [--model] --print-timeout 840s [--effort][--conversation] -p <prompt>
  const adapter = (extra = [], fmt = "stream-json") => ["--output-format", fmt, "--mode", "accept-edits", "--print-timeout", "840s", ...extra, "-p", PROMPT];
  SUITES["antigravity"] = [
    ...spawnFailures("antigravity", version, bin, adapter(), { stdinMode: "ignore" }),
    ["antigravity", "version", { ...base, args: ["--version"], timeoutMs: 30_000 }],
    ["antigravity", "help", { ...base, args: ["--help"], timeoutMs: 30_000 }],
    ["antigravity", "no-credentials", { ...base, note: "适配器原样 argv（stream-json），隔离 HOME 无 Google 登录。重点核：输出格式到底认不认 stream-json。给足时间让它自己的 60s 认证超时先到", args: adapter(), timeoutMs: 100_000 }],
    ["antigravity", "output-format-text", { ...base, note: "两份旧文档冲突的另一边：text", args: adapter([], "text"), timeoutMs: 15_000 }],
    ["antigravity", "output-format-bogus", { ...base, args: adapter([], "bogus"), timeoutMs: 15_000 }],
    ["antigravity", "fake-key-env", { ...base, note: "GEMINI_API_KEY/GOOGLE_API_KEY=假 key，看它吃不吃 env 凭据", args: adapter(), envExtra: { GEMINI_API_KEY: FAKE.google, GOOGLE_API_KEY: FAKE.google }, timeoutMs: 15_000 }],
    ["antigravity", "bad-flag", { ...base, args: ["--definitely-not-a-flag"], timeoutMs: 30_000 }],
    ["antigravity", "flags-after-p", { ...base, note: "静态结论：--model/--effort 在 -p 后会被吞。把旗放 -p 后对比", args: ["-p", PROMPT, "--output-format", "stream-json", "--model", "some-model"], timeoutMs: 15_000 }],
    ["antigravity", "effort-bogus", { ...base, args: adapter(["--effort", "bogus"]), timeoutMs: 30_000 }],
    ["antigravity", "models-no-credentials", { ...base, note: "模型目录命令无登录形态（A1/A3 要用）", args: ["models"], timeoutMs: 20_000 }],
    ["antigravity", "killed", { ...base, args: adapter(), killAfterMs: 900, timeoutMs: 30_000 }],
  ];
}

// ---------------- hermes ----------------
{
  // 官方 install.sh 隔离安装；入口在隔离 HOME 的 ~/.local/bin/hermes 或安装目录 venv。
  const candidates = [
    join(BASE, "installs/hermes-user-home/.local/bin/hermes"),
    join(BASE, "installs/hermes-agent/venv/bin/hermes"),
    join(BASE, "installs/hermes-home/hermes-agent/venv/bin/hermes"),
  ];
  const bin = candidates.find((c) => existsSync(c)) ?? candidates[0];
  const version = "hermes-agent v1.0.8 stable (hermes-agent.nousresearch.com/install.sh, --skip-setup --skip-browser --skip-computer-use)";
  const env = (d) => ({ HERMES_HOME: join(d.data, "hermes") });
  const base = { version, command: bin, envExtra: env, stdinMode: "ignore" };
  // hermes.ts chat 通道：chat --oneshot -q <text> [--model][--reasoning]（拼接没人证实过）
  SUITES["hermes"] = [
    ...spawnFailures("hermes", version, bin, ["chat", "--oneshot", "-q", PROMPT], { envExtra: env, stdinMode: "ignore" }),
    ["hermes", "version", { ...base, args: ["--version"], timeoutMs: 60_000 }],
    ["hermes", "help", { ...base, args: ["--help"], timeoutMs: 60_000 }],
    ["hermes", "chat-help", { ...base, args: ["chat", "--help"], timeoutMs: 60_000 }],
    ["hermes", "chat-oneshot-no-credentials", { ...base, note: "重点核：适配器拼接的 chat --oneshot -q 到底成不成立，隔离 HERMES_HOME 无 config", args: ["chat", "--oneshot", "-q", PROMPT], timeoutMs: 90_000 }],
    ["hermes", "oneshot-flag", { ...base, note: "顶层 -z/--oneshot 候选入口", args: ["-z", PROMPT], timeoutMs: 90_000 }],
    ["hermes", "query-flag", { ...base, args: ["-q", PROMPT], timeoutMs: 90_000 }],
    ["hermes", "fake-key", { ...base, note: "OPENROUTER_API_KEY/OPENAI_API_KEY=假 key + chat --oneshot -q", args: ["chat", "--oneshot", "-q", PROMPT], envExtra: (d) => ({ ...env(d), OPENROUTER_API_KEY: FAKE.openai, OPENAI_API_KEY: FAKE.openai }), timeoutMs: 120_000 }],
    ["hermes", "bad-flag", { ...base, args: ["chat", "--definitely-not-a-flag"], timeoutMs: 60_000 }],
    ["hermes", "bad-subcommand", { ...base, args: ["definitely-not-a-command"], timeoutMs: 60_000 }],
    // 上面全是全新 HERMES_HOME：官方安装的依赖绑在安装时的 home 里，换空 home 直接
    // ModuleNotFoundError。下面改用安装自己的 home（我们隔离装的、无凭据、跳过 setup），
    // 这才是用户真机上会遇到的形态。
    ...[
      ["installed-home-help", ["--help"], "官方 CLI 帮助"],
      ["installed-home-chat-help", ["chat", "--help"], "chat 子命令旗表"],
      ["installed-home-chat-oneshot", ["chat", "--oneshot", "-q", PROMPT], "重点核：适配器拼接 chat --oneshot -q"],
      ["installed-home-oneshot", ["-z", PROMPT], "顶层 -z"],
      ["installed-home-query", ["-q", PROMPT], "顶层 -q"],
      ["installed-home-chat-q", ["chat", "-q", PROMPT], "S1 说的管道 headless 形态 chat -q"],
      ["installed-home-bad-flag", ["chat", "--definitely-not-a-flag"], "坏旗"],
      ["installed-home-bad-subcommand", ["definitely-not-a-command"], "坏子命令"],
      ["installed-home-status", ["status"], "登录/配置状态探测候选"],
      ["installed-home-doctor", ["doctor"], "官方诊断"],
    ].map(([scenario, args, note]) => ["hermes", scenario, { ...base, note, args, envExtra: { HERMES_HOME: join(BASE, "installs/hermes-home") }, timeoutMs: 90_000 }]),
    ["hermes", "installed-home-fake-key", { ...base, note: "假 key env + chat -q", args: ["chat", "-q", PROMPT], envExtra: { HERMES_HOME: join(BASE, "installs/hermes-home"), OPENROUTER_API_KEY: FAKE.openai, OPENAI_API_KEY: FAKE.openai }, timeoutMs: 120_000 }],
    ["hermes", "installed-home-stream-json", { ...base, note: "重点核：chat -q --format stream-json（适配器没用这条，chat 通道自认无流式）。无凭据", args: ["chat", "-q", PROMPT, "--format", "stream-json"], envExtra: { HERMES_HOME: join(BASE, "installs/hermes-home") }, timeoutMs: 90_000 }],
    ["hermes", "installed-home-stream-json-mock-401", { ...base, note: "--provider custom --base-url 本机 mock 401 + 假 key + stream-json", args: ["chat", "-q", PROMPT, "--format", "stream-json", "--provider", "custom", "--base-url", `${MOCK}/v1`, "--api-key", FAKE.openai, "-m", "probe-model"], envExtra: { HERMES_HOME: join(BASE, "installs/hermes-home") }, timeoutMs: 120_000 }],
    ["hermes", "killed", { ...base, args: ["chat", "--oneshot", "-q", PROMPT], killAfterMs: 1500, timeoutMs: 30_000 }],
  ];
}


// ---------------- cc-haha（只黑盒官方 Releases 二进制） ----------------
// 来源：github.com/NanmiCoder/cc-haha Releases v0.9.6 Linux x64 .deb，解包后
// 只按文件名定位 sidecar 并调用它。没有克隆、没有读源码、没有反编译；语义
// 判断只来自这里录到的黑盒行为 + 官方文档站公开说明 + S1 已写明的必须语义。
{
  const binaries = join(BASE, "installs/cc-haha/opt/Claude Code Haha/resources/app.asar.unpacked/src-tauri/binaries");
  const bin = join(binaries, "claude-sidecar-x86_64-unknown-linux-gnu");
  const version = "cc-haha v0.9.6 Linux x64 sidecar (official Releases .deb, black-box only)";
  const env = (d) => ({ CLAUDE_CONFIG_DIR: join(d.data, "claude"), DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1" });
  const base = { version, command: bin, envExtra: env, stdinMode: "ignore" };
  const cli = ["cli", "--app-root", binaries];
  // cc-haha.ts：cli --app-root <dir> [--resume] -p <prompt> --model <m> --settings <f> [--effort][--permission-mode] --verbose --output-format stream-json
  const adapter = (extra = []) => (d) => [...cli, "-p", PROMPT, "--model", "grok-4.7", "--settings", join(d.work, "settings.json"), ...extra, "--verbose", "--output-format", "stream-json"];
  const setup = (d) => writeFileSync(join(d.work, "settings.json"), JSON.stringify({ model: "grok-4.7" }));
  SUITES["cc-haha"] = [
    ...spawnFailures("cc-haha", version, bin, cli, { envExtra: env, stdinMode: "ignore" }),
    ["cc-haha", "sidecar-help", { ...base, args: ["--help"], timeoutMs: 30_000 }],
    ["cc-haha", "cli-help", { ...base, args: [...cli, "--help"], timeoutMs: 30_000 }],
    ["cc-haha", "cli-version", { ...base, note: "隔离安装自己的版本命令（用户真实目录禁止）", args: [...cli, "--version"], timeoutMs: 30_000 }],
    ["cc-haha", "no-credentials", { ...base, note: "适配器原样 argv，隔离 CLAUDE_CONFIG_DIR + 临时 settings（无密钥）", args: adapter(), setup, timeoutMs: 60_000 }],
    ["cc-haha", "fake-key-mock-401", { ...base, note: "假 key + ANTHROPIC_BASE_URL 本机 mock 401", args: adapter(), setup, envExtra: (d) => ({ ...env(d), ANTHROPIC_API_KEY: FAKE.anthropic, ANTHROPIC_BASE_URL: MOCK }), timeoutMs: 45_000 }],
    ["cc-haha", "effort-auto", { ...base, note: "对照官方 Claude Code：auto 在这里是不是真取值", args: adapter(["--effort", "auto"]), setup, timeoutMs: 60_000 }],
    ["cc-haha", "resume-spelling", { ...base, note: "重点核：--resume 拼写（手册 -r，规格 --resume）", args: (d) => [...cli, "--resume", "11111111-2222-4333-8444-555555555555", "-p", PROMPT, "--model", "grok-4.7", "--settings", join(d.work, "settings.json"), "--verbose", "--output-format", "stream-json"], setup, timeoutMs: 60_000 }],
    ["cc-haha", "bad-flag", { ...base, args: [...cli, "-p", PROMPT, "--definitely-not-a-flag"], timeoutMs: 30_000 }],
    ["cc-haha", "killed", { ...base, args: adapter(), setup, killAfterMs: 700, timeoutMs: 30_000 }],
  ];
}

const wanted = process.argv.slice(2);
const names = wanted.length ? wanted : Object.keys(SUITES);
for (const name of names) {
  if (!SUITES[name.split(":")[0]]) { console.error(`未知 suite ${name}（有：${Object.keys(SUITES).join(", ")}）`); process.exit(1); }
  const [suite, only] = name.split(":");
  for (const [harness, scenario, spec] of SUITES[suite].filter((x) => !only || x[1] === only)) {
    try { await run(harness, scenario, spec); }
    catch (err) { console.error(`${harness}/${scenario} 录制失败：${err.message}`); guardDirty = true; }
  }
}
if (guardDirty) { mock401.close(); console.error("快照守卫报警或录制失败：见各证据 snapshot_guard"); process.exit(2); }
mock401.close();
console.log("全部场景守卫干净");
