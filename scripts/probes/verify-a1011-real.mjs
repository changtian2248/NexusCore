#!/usr/bin/env node
// A10/A11 真实安装验收：拿 A2 隔离装好的七家真货验探测和装后校验。
// 不碰用户目录、不登录、不付费：探测只 stat，探针只有 --version 且
// HOME 指临时目录。cc-haha 只按文件名定位，不读它的任何文件内容。
//
// 用法：A2_PROBE_BASE=/path/to/probe-env node scripts/probes/verify-a1011-real.mjs
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.env.A2_PROBE_BASE;
if (!BASE) {
  console.error("必须设 A2_PROBE_BASE（A2 隔离安装根）");
  process.exit(1);
}
const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dist = join(repo, "apps", "server", "dist");
const { ClaudeCodeAdapter } = await import(join(dist, "adapters", "claude-code.js"));
const { CodexAdapter } = await import(join(dist, "adapters", "codex.js"));
const { AntigravityAdapter } = await import(join(dist, "adapters", "antigravity.js"));
const { HermesAdapter } = await import(join(dist, "adapters", "hermes.js"));
const { McodeAdapter } = await import(join(dist, "adapters", "mcode.js"));
const { CcHahaAdapter } = await import(join(dist, "adapters", "cc-haha.js"));
const { DshAdapter } = await import(join(dist, "adapters", "dsh.js"));
const { verifySlotStructure, probeSlot } = await import(join(dist, "install", "verify.js"));
const { environmentDiagnostics } = await import(join(dist, "install", "diagnostics.js"));
const { AdapterRegistry } = await import(join(dist, "registry.js"));

const installs = join(BASE, "installs");
const work = mkdtempSync(join(tmpdir(), "a1011-真实验收 路径-"));
const home = join(work, "home");
const data = join(work, "data");
const bin = join(work, "bin");
for (const dir of [home, data, bin, join(home, ".local", "bin")]) mkdirSync(dir, { recursive: true });

// 模拟官方形态：agy 和 hermes 在 ~/.local/bin，npm 家的全局 bin 链接到包内入口。
symlinkSync(join(installs, "antigravity", "agy"), join(home, ".local", "bin", "agy"));
writeFileSync(
  join(home, ".local", "bin", "hermes"),
  `#!/bin/sh\nexec ${join(installs, "hermes-agent", ".hermes", "bin", "hermes")} "$@"\n`,
);
chmodSync(join(home, ".local", "bin", "hermes"), 0o755);
symlinkSync(join(installs, "claude-code", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"), join(bin, "claude"));
symlinkSync(join(installs, "codex", "node_modules", "@openai", "codex", "bin", "codex.js"), join(bin, "codex"));
symlinkSync(join(installs, "mcode-full", "node_modules", "@minimax-ai", "code", "cli.js"), join(bin, "mcode"));

const adapters = [
  new ClaudeCodeAdapter({ homeDir: home, dataDir: data, envPath: bin, platform: "linux" }),
  new CodexAdapter({ homeDir: home, dataDir: data, envPath: bin, platform: "linux" }),
  new McodeAdapter({ homeDir: home, dataDir: data, envPath: bin, platform: "linux" }),
  new AntigravityAdapter({ homeDir: home, dataDir: data, envPath: bin, platform: "linux" }),
  new HermesAdapter({ homeDir: home, dataDir: data, env: { PATH: bin }, platform: "linux" }),
  new CcHahaAdapter({
    homeDir: home,
    dataDir: data,
    envPath: bin,
    platform: "linux",
    systemDirs: [join(installs, "cc-haha", "opt", "Claude Code Haha", "resources", "app.asar.unpacked", "src-tauri", "binaries")],
  }),
  new DshAdapter({ dataDir: data, homeDir: home, envPath: bin, platform: "linux", env: { NPM_CONFIG_PREFIX: join(installs, "dsh-0.2.2-rc.5", "..", "dsh-0.2.2-rc.5") } }),
];

const report = { detection: [], structure: [], probes: [], diagnostics: null };
for (const adapter of adapters) {
  const d = await adapter.describe();
  report.detection.push({
    id: d.id,
    installed: d.installed,
    version: d.version,
    source: d.detection?.source ?? null,
    path: (d.detection?.path ?? "").replaceAll(BASE, "<A2>").replaceAll(work, "<WORK>"),
    version_source: d.detection?.version_source ? d.detection.version_source.replaceAll(BASE, "<A2>").replaceAll(work, "<WORK>") : null,
    reason: (d.detection?.reason ?? "").replaceAll(BASE, "<A2>").replaceAll(work, "<WORK>"),
  });
  console.log(`[探测] ${d.id}: installed=${d.installed} version=${d.version ?? "未知"} via=${d.detection?.source}`);
}

// 装后结构校验对真货：四家正式安装要过，mcode 的 ignore-scripts 空壳要被抓。
const structureCases = [
  ["claude-code", join(installs, "claude-code"), "@anthropic-ai/claude-code", "2.1.353"],
  ["codex", join(installs, "codex"), "@openai/codex", "0.179.0"],
  ["mcode", join(installs, "mcode-full"), "@minimax-ai/code", "0.8.9"],
  ["mcode-ignore-scripts", join(installs, "mcode"), "@minimax-ai/code", "0.8.9"],
  ["dsh", join(installs, "dsh-0.2.2-rc.5"), "@deepseek-ai/dsh", "0.2.2-rc.5"],
  ["dsh", join(installs, "dsh-0.3.0-rc.4"), "@deepseek-ai/dsh", "0.3.0-rc.4"],
];
for (const [label, root, pkg, version] of structureCases) {
  const harness = label.startsWith("mcode") ? "mcode" : label;
  const result = verifySlotStructure(harness, root, pkg, version, "linux");
  report.structure.push({ label, version, ok: result.ok, checks: result.checks.map((c) => ({ name: c.name, ok: c.ok })) });
  console.log(`[结构] ${label}@${version}: ${result.ok ? "通过" : "失败"} ${result.checks.filter((c) => !c.ok).map((c) => c.detail).join("; ")}`);
  if (result.ok && result.binPath && label !== "claude-code") {
    // claude 的原生二进制探针也跑，但单独标：它可能想联网检查更新，
    // env 里已经关了自动更新和遥测。
    const probeHome = join(work, `probe-${label}-${version}`);
    mkdirSync(probeHome, { recursive: true });
    const probe = await probeSlot(harness, result.binPath, probeHome, process.execPath);
    report.probes.push({ label, version, ok: probe.ok, detail: probe.detail });
    console.log(`[探针] ${label}@${version}: ${probe.detail}`);
  }
}
{
  const root = join(installs, "claude-code");
  const result = verifySlotStructure("claude-code", root, "@anthropic-ai/claude-code", "2.1.353", "linux");
  const probeHome = join(work, "probe-claude");
  mkdirSync(probeHome, { recursive: true });
  const probe = await probeSlot("claude-code", result.binPath, probeHome, process.execPath);
  report.probes.push({ label: "claude-code", version: "2.1.353", ok: probe.ok, detail: probe.detail });
  console.log(`[探针] claude-code: ${probe.detail}`);
}

const registry = new AdapterRegistry();
for (const adapter of adapters) registry.register(adapter);
const diagnostics = await environmentDiagnostics(registry, { dataDir: data, port: null });
report.diagnostics = diagnostics.checks.map((c) => ({ id: c.id, status: c.status, detail: c.id === "proxy" ? "配了代理（主机已从证据里抹掉，界面上只显示协议和主机）" : c.detail.replaceAll(work, "<WORK>") }));
for (const check of diagnostics.checks) console.log(`[诊断] ${check.label}: ${check.status} — ${check.detail}`);

const out = process.env.A1011_EVIDENCE;
if (out) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`证据写到 ${out}`);
}
const failed =
  report.detection.filter((d) => d.id !== "dsh" && !d.installed).length +
  report.structure.filter((s) => (s.label.includes("ignore") ? s.ok : !s.ok)).length +
  report.probes.filter((p) => !p.ok).length;
console.log(failed === 0 ? "真实验收全过" : `真实验收有 ${failed} 项不对`);
process.exit(failed === 0 ? 0 : 1);
