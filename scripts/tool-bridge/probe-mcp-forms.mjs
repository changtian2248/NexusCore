#!/usr/bin/env node
// A8：七家 MCP 形态的零成本探针（只跑官方二进制的 --help / mcp 子命令帮助）。
//
// 目的不是接通，是把「这家将来怎么注入工具桥」的声明钉在真证据上：
// 配置文件、启动参数还是插件，help 里写了才算；help 里没有的就标
// 未验证/有限，不拿同族想象凑。cc-haha 只黑盒官方二进制。
//
// 用法：node scripts/tool-bridge/probe-mcp-forms.mjs [--probe-env <目录>]
// 证据：docs/evidence/a8-tool-bridge/mcp-forms.json（帮助文本截断+脱敏路径）
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const probeEnvArg = process.argv.indexOf("--probe-env");
const P =
  probeEnvArg >= 0
    ? process.argv[probeEnvArg + 1]
    : (process.env.NEXUSCORE_PROBE_ENV ?? join(homedir(), "workspace/nexuscore/probe-env-a2"));
const ccBinaries = join(P, "installs/cc-haha/opt/Claude Code Haha/resources/app.asar.unpacked/src-tauri/binaries");

const SUITES = [
  {
    harness: "claude-code",
    command: join(P, "installs/claude-code/node_modules/.bin/claude"),
    probes: [["mcp", "--help"], ["mcp", "add", "--help"]],
  },
  {
    harness: "cc-haha",
    command: join(ccBinaries, "claude-sidecar-x86_64-unknown-linux-gnu"),
    prefix: ["cli", "--app-root", ccBinaries],
    probes: [["mcp", "--help"]],
  },
  {
    harness: "codex",
    command: join(P, "installs/codex/node_modules/.bin/codex"),
    probes: [["mcp", "--help"], ["mcp", "add", "--help"], ["--help"]],
  },
  {
    harness: "antigravity",
    command: join(P, "installs/antigravity/agy"),
    probes: [["mcp", "--help"], ["mcp", "add", "--help"]],
  },
  {
    harness: "mcode",
    command: process.execPath,
    prefix: [join(P, "installs/mcode-full/node_modules/@minimax-ai/code/cli.js")],
    probes: [["mcp", "--help"], ["exec", "--help"]],
  },
  {
    harness: "hermes",
    command: join(P, "installs/hermes-user-home/.local/bin/hermes"),
    probes: [["mcp", "--help"], ["mcp", "add", "--help"]],
    timeoutMs: 120_000,
    // A2 结论：Hermes 是 install_per_home，只改 HERMES_HOME 直接 ModuleNotFoundError。
    envExtra: { HERMES_HOME: join(P, "installs/hermes-home") },
  },
  {
    harness: "dsh",
    command: join(P, "installs/dsh-0.3.0-rc.4/node_modules/.bin/dsh"),
    probes: [["--help"], ["mcp", "--help"]],
  },
];

function run(command, args, env, cwd, timeoutMs) {
  return new Promise((resolveRun) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolveRun({ stdout, stderr: `${stderr}\nspawn error: ${e.message}`, code: null });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ stdout, stderr, code });
    });
  });
}

const clean = (text, dir) =>
  text
    .replaceAll(dir, "<TMP>")
    .replaceAll(homedir(), "<HOME>")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .slice(0, 6000);

const evidence = { recorded_at: new Date().toISOString(), method: "官方二进制 --help/mcp 子命令帮助，隔离 HOME，零网络零凭据", harnesses: {} };

for (const suite of SUITES) {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-a8-forms-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  if (!existsSync(suite.command) && suite.command !== process.execPath) {
    evidence.harnesses[suite.harness] = { status: "blocked", reason: "二进制不在 A2 隔离安装里" };
    console.log(suite.harness, "BLOCKED");
    continue;
  }
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    CLAUDE_CONFIG_DIR: join(dir, "claude"),
    CODEX_HOME: join(dir, "codex"),
    HERMES_HOME: join(dir, "hermes"),
    MINIMAX_DATA_DIR: join(dir, "minimax"),
    DISABLE_TELEMETRY: "1",
    DISABLE_AUTOUPDATER: "1",
    DO_NOT_TRACK: "1",
    NO_COLOR: "1",
  };
  for (const d of [env.CLAUDE_CONFIG_DIR, env.CODEX_HOME, env.HERMES_HOME, env.MINIMAX_DATA_DIR]) mkdirSync(d, { recursive: true });
  Object.assign(env, suite.envExtra ?? {});
  const rows = [];
  for (const probe of suite.probes) {
    const args = [...(suite.prefix ?? []), ...probe];
    const { stdout, stderr, code } = await run(suite.command, args, env, dir, suite.timeoutMs ?? 60_000);
    rows.push({
      args: probe,
      exit_code: code,
      stdout: clean(stdout, dir),
      stderr: clean(stderr, dir).slice(0, 1500),
    });
    console.log(suite.harness, probe.join(" "), "exit", code, "stdout", stdout.length);
  }
  evidence.harnesses[suite.harness] = { probes: rows };
  rmSync(dir, { recursive: true, force: true });
}

mkdirSync(join(ROOT, "docs/evidence/a8-tool-bridge"), { recursive: true });
writeFileSync(
  join(ROOT, "docs/evidence/a8-tool-bridge/mcp-forms.json"),
  `${JSON.stringify(evidence, null, 2)}\n`,
);
console.log("证据已写 docs/evidence/a8-tool-bridge/mcp-forms.json");
