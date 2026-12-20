#!/usr/bin/env node
// C10 零成本探针：开关拼写以官方二进制为准，文档写的不算数。
// 全部隔离 HOME，不登录、不花额度、不碰用户目录。cc-haha 不在这里
// （它跑了真 canary，黑盒证据更硬）。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const P = process.env.NEXUSCORE_PROBE_ENV ?? join(homedir(), "workspace/nexuscore/probe-env-a2");
const HOME = join(tmpdir(), "nxc-c10-probe-home");
mkdirSync(HOME, { recursive: true });
const env = { ...process.env, HOME, NO_COLOR: "1" };
for (const k of Object.keys(env)) if (/KEY|TOKEN|SECRET/.test(k)) delete env[k];

function run(cmd, args, extra = {}) {
  const r = spawnSync(cmd, args, { env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 });
  return { exit: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
const lines = (s, re) => s.split("\n").filter((l) => re.test(l)).map((l) => l.trim()).slice(0, 20);

const evidence = { recorded_at: new Date().toISOString(), method: "官方隔离安装（A2）零成本探针：隔离 HOME、无凭据、无网络调用", harnesses: {} };

// Claude Code
{
  const bin = join(P, "installs/claude-code/node_modules/.bin/claude");
  const help = run(bin, ["--help"]);
  evidence.harnesses["claude-code"] = {
    version: run(bin, ["--version"]).out.trim(),
    settings_flag: lines(help.out, /--settings <file-or-json>/),
    bare_mentions_auto_memory: /auto-memory/.test(help.out),
    conclusion: "--settings 是正式旗；autoMemoryEnabled/autoDreamEnabled + CLAUDE_CODE_DISABLE_AUTO_MEMORY 的实际效果由模型 canary 证明",
  };
}
// Codex：默认值 + 键拼写（未知键报错 = 反证真键）
{
  const bin = join(P, "installs/codex/node_modules/.bin/codex");
  const home = join(HOME, "codex-home"); mkdirSync(home, { recursive: true });
  const extra = { CODEX_HOME: home };
  const features = run(bin, ["features", "list"], extra);
  const withFlags = run(bin, ["--disable", "memories", "--disable", "external_agent_memory_import", "-c", "features.memories=false", "-c", "memories.use_memories=false", "-c", "memories.generate_memories=false", "features", "list"], extra);
  const badKey = run(bin, ["-c", "memories.definitely_not_a_key=false", "features", "list"], extra);
  evidence.harnesses.codex = {
    version: run(bin, ["--version"], extra).out.trim(),
    memory_features_default: lines(features.out, /memor/),
    full_flag_table_exit: withFlags.exit,
    memory_features_with_flags: lines(withFlags.out, /memor/),
    unknown_key_rejected: /unknown configuration field/.test(badKey.out),
    conclusion: "memories 默认 false 但 external_agent_memory_import 默认 true（旧代码没关后者）；use_memories/generate_memories 是真键",
  };
}
// DSH 三槽 dump-config
{
  const slots = {};
  for (const v of ["0.1.7-rc.2", "0.2.2-rc.5", "0.3.0-rc.4"]) {
    const bin = join(P, `installs/dsh-${v}/node_modules/.bin/dsh`);
    const home = join(HOME, `dsh-${v}`); mkdirSync(home, { recursive: true });
    const dump = run(bin, ["--profile", "headless", "--dump-config"], { DSH_HOME: home });
    slots[v] = {
      dump_exit: dump.exit,
      memory_lines: lines(dump.out, /memory/i),
      agent_instructions: /agent-instructions/.test(dump.out),
      plugins: (dump.out.match(/^- id:/gm) ?? []).length,
    };
  }
  evidence.harnesses.dsh = { slots, conclusion: "三槽 headless 都没有记忆插件（只有 sqlite :memory:）；风险在用户插件，启动时扫 profile" };
}
// Hermes：官方配置示例的键 + 探针环境状态
{
  const example = readFileSync(join(P, "installs/hermes-agent/cli-config.yaml.example"), "utf8");
  const block = example.slice(example.indexOf("\nmemory:"), example.indexOf("\nmemory:") + 700);
  const hermes = run(join(P, "installs/hermes-user-home/.local/bin/hermes"), ["chat", "--help"], { HERMES_HOME: join(HOME, "hermes") });
  evidence.harnesses.hermes = {
    memory_block_keys: lines(block, /memory_enabled|user_profile_enabled|nudge_interval/),
    toolsets_documented: lines(example, /session_search -|memory\s+- Persistent/),
    probe_env_binary: hermes.exit === 0 ? "能跑" : `起不来：${hermes.out.trim().split("\n").at(-1)}`,
    conclusion: "键名层级核过；探针 venv 坏了（缺 ruamel），真回合要先重装 + 供应商 Key",
  };
}
// MiniMax：三个入口旗表里找记忆开关
{
  const cli = join(P, "installs/mcode-full/node_modules/@minimax-ai/code/cli.js");
  const helps = {};
  for (const args of [["--help"], ["exec", "--help"], ["acp", "--help"], ["app-server", "--help"]]) {
    const r = run(process.execPath, [cli, ...args]);
    helps[args.join(" ")] = { exit: r.exit, memory_lines: lines(r.out, /memory/i), append_system_prompt: /--append-system-prompt-file/.test(r.out), profile: /--profile/.test(r.out), mode: lines(r.out, /--mode/) };
  }
  evidence.harnesses.mcode = { version: run(process.execPath, [cli, "--version"]).out.trim(), helps, conclusion: "三个入口都没有关原生记忆的旗；exec 有正式的 --append-system-prompt-file；lightweight 不是关闭证明" };
}
// Antigravity
{
  const bin = join(P, "installs/antigravity/agy");
  const help = run(bin, ["--help"]);
  evidence.harnesses.antigravity = {
    version: run(bin, ["--version"]).out.trim(),
    disable_slash: lines(help.out, /disable-slash/),
    settings_flag: lines(help.out, /--settings/),
    memory_or_home_flags: lines(help.out, /memory|data-dir|profile|home/i),
    conclusion: "能堵 /learn 展开，没有隔离/自动回忆开关；要本人 Google 账号登录，且登录也改变不了没隔离",
  };
}

const out = join(ROOT, "docs/evidence/c10-takeover");
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "zero-cost-probes.json"), `${JSON.stringify(evidence, null, 2)}\n`);
for (const [h, v] of Object.entries(evidence.harnesses)) console.log(h, "-", v.conclusion);
