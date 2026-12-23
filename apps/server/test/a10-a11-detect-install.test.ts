import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Readable } from "node:stream";
import { after, describe, it } from "node:test";
import { bundledNodeVerdicts, nodeEnginesVerdict } from "@nexuscore/contracts";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import { CcHahaAdapter } from "../src/adapters/cc-haha.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code.js";
import { CodexAdapter } from "../src/adapters/codex.js";
import { classifyHomePath } from "../src/adapters/common/detect.js";
import { findBundledNpm as findBundledNpmForTest } from "../src/install/verify.js";
import { detectDshCapabilities } from "../src/adapters/dsh-capabilities.js";
import { DshAdapter } from "../src/adapters/dsh.js";
import { HermesAdapter } from "../src/adapters/hermes.js";
import { McodeAdapter } from "../src/adapters/mcode.js";
import { Store } from "../src/db.js";
import { environmentDiagnostics, redactProxy } from "../src/install/diagnostics.js";
import { InstallCenter, knownUnusable, type SpawnedProcess } from "../src/install/engine.js";
import { readSlots, slotHome, slotRoot, writeSlots } from "../src/install/slots.js";
import { probeSlot, verifySlotStructure } from "../src/install/verify.js";
import { AdapterRegistry } from "../src/registry.js";
import { defaultAdapters } from "../src/adapters/index.js";
import { okProbe, writeRealisticSlot } from "./support-install.js";

/**
 * A10 跨平台探测 + A11 安装引擎。
 *
 * 探测测试按宿主分开写可执行位那部分：Windows 上跑 linux 分支时文件位
 * 恒不是 POSIX 的样子，断言它就是自找红。形态逻辑（扩展名、布局、
 * 顺序）两边都验。
 */

const roots: string[] = [];
const posix = process.platform !== "win32";

function scratch(label = "a1011-"): { root: string; home: string; data: string; bin: string } {
  const root = mkdtempSync(join(tmpdir(), label));
  roots.push(root);
  const home = join(root, "home");
  const data = join(root, "data");
  const bin = join(root, "bin");
  for (const dir of [home, data, bin]) mkdirSync(dir, { recursive: true });
  return { root, home, data, bin };
}

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function exe(path: string, body = "#!/bin/sh\necho hi\n"): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

function file(path: string, body = "x"): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  return path;
}

describe("A10 Linux 探测（BUG-A10-1 的回归）", () => {
  it("PATH 上可执行的 claude/codex/agy 全找得到，不再说 agy.exe", { skip: !posix }, async () => {
    const dir = scratch();
    exe(join(dir.bin, "claude"));
    exe(join(dir.bin, "codex"));
    exe(join(dir.bin, "agy"));
    exe(join(dir.bin, "claude-haha"));

    const claude = await new ClaudeCodeAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: dir.bin, platform: "linux" }).describe();
    assert.equal(claude.installed, true);
    assert.equal(claude.detection?.source, "path");
    assert.equal(claude.detection?.path, join(dir.bin, "claude"));
    assert.equal(claude.version, null); // 附近没 package.json，老实说版本未知
    assert.match(claude.detection?.reason ?? "", /版本未知/);

    const codex = await new CodexAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: dir.bin, platform: "linux" }).describe();
    assert.equal(codex.installed, true);
    assert.equal(codex.detection?.source, "path");

    const agy = await new AntigravityAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: dir.bin, platform: "linux" }).describe();
    assert.equal(agy.installed, true);
    assert.equal(agy.detection?.source, "path");
    assert.match(agy.unavailable_reason ?? "", /受管 HOME/);
  });

  it("没可执行位的同名文件不算安装", { skip: !posix }, async () => {
    const dir = scratch();
    file(join(dir.bin, "claude"));
    chmodSync(join(dir.bin, "claude"), 0o644);
    const descriptor = await new ClaudeCodeAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: dir.bin, platform: "linux" }).describe();
    assert.equal(descriptor.installed, false);
    assert.match(descriptor.unavailable_reason ?? "", /一键装|手选/);
    assert.equal(/claude\.exe/.test(descriptor.unavailable_reason ?? ""), false);
  });

  it("npm 全局 POSIX 布局（lib/node_modules）从 PATH 反推，版本静态读", { skip: !posix }, async () => {
    const dir = scratch();
    const prefix = join(dir.root, "npm-global");
    mkdirSync(join(prefix, "bin"), { recursive: true });
    writeRealisticSlot(join(prefix, "lib"), "@openai/codex", "0.179.0", "linux");
    // PATH 里只有空的 bin（全局 bin 没装 shim 的形态），包靠布局反推。
    const descriptor = await new CodexAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: join(prefix, "bin"),
      platform: "linux",
    }).describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, "0.179.0");
    assert.equal(descriptor.detection?.source, "global_npm");
    assert.match(descriptor.detection?.reason ?? "", /原生二进制/);
    assert.match(descriptor.detection?.version_source ?? "", /package\.json$/);
  });

  it("PATH 符号链接跟到包里读版本", { skip: !posix }, async () => {
    const dir = scratch();
    const prefix = join(dir.root, "g");
    writeRealisticSlot(join(prefix, "lib"), "@minimax-ai/code", "0.8.9");
    mkdirSync(join(prefix, "bin"), { recursive: true });
    symlinkSync(join(prefix, "lib", "node_modules", "@minimax-ai", "code", "cli.js"), join(prefix, "bin", "mcode"));
    const descriptor = await new McodeAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: join(prefix, "bin"), platform: "linux" }).describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, "0.8.9");
    assert.equal(descriptor.detection?.source, "path");
  });

  it("官方默认位置：agy/hermes/cc-haha sidecar", { skip: !posix }, async () => {
    const dir = scratch();
    exe(join(dir.home, ".local", "bin", "agy"));
    const hermesExe = exe(join(dir.home, ".local", "bin", "hermes"), `#!/bin/sh\nexec ${join(dir.root, "hermes-agent", ".hermes", "bin", "hermes")} "$@"\n`);
    void hermesExe;
    file(join(dir.root, "hermes-agent", "pyproject.toml"), '[project]\nname = "hermes-agent"\nversion = "1.0.6"\n');
    const binaries = join(dir.root, "opt", "binaries");
    const archWord = process.arch === "arm64" ? "aarch64" : "x86_64";
    const linuxSidecar = `claude-sidecar-${archWord}-unknown-linux-gnu`;
    exe(join(binaries, linuxSidecar));

    const agy = await new AntigravityAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: "", platform: "linux" }).describe();
    assert.equal(agy.detection?.source, "default_location");

    const hermes = await new HermesAdapter({ homeDir: dir.home, dataDir: dir.data, env: { PATH: "" }, platform: "linux" }).describe();
    assert.equal(hermes.installed, true);
    assert.equal(hermes.version, "1.0.6"); // 跟 shim 到 pyproject，不执行 --version
    assert.equal(hermes.detection?.source, "default_location");
    assert.equal(/\{/.test(hermes.unavailable_reason ?? ""), false); // 不再把 JSON 甩给用户

    const cc = await new CcHahaAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: "",
      platform: "linux",
      systemDirs: [binaries],
    }).describe();
    assert.equal(cc.installed, true);
    assert.match(cc.detection?.path ?? "", new RegExp(`${linuxSidecar}$`));
    assert.equal(cc.version, null);

    // 显式注入 arm64：确认产品探测支持 aarch64 三元组，并拒绝异构 x86_64 二进制。
    const armBinaries = join(dir.root, "opt", "binaries-arm64");
    exe(join(armBinaries, "claude-sidecar-x86_64-unknown-linux-gnu"));
    const ccMismatch = await new CcHahaAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: "",
      platform: "linux",
      arch: "arm64",
      systemDirs: [armBinaries],
    }).describe();
    assert.equal(ccMismatch.installed, false);
    exe(join(armBinaries, "claude-sidecar-aarch64-unknown-linux-gnu"));
    const ccArm = await new CcHahaAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: "",
      platform: "linux",
      arch: "arm64",
      systemDirs: [armBinaries],
    }).describe();
    assert.equal(ccArm.installed, true);
    assert.match(ccArm.detection?.path ?? "", /claude-sidecar-aarch64-unknown-linux-gnu$/);
  });

  it("Hermes runtime 形态找 python3，不只认 python.exe", { skip: !posix }, async () => {
    const dir = scratch();
    const runtime = join(dir.root, "runtime");
    file(join(runtime, "entry.py"), "# hermes\n");
    exe(join(dir.bin, "python3"));
    file(join(dir.data, "harness", "hermes", "config.json"), JSON.stringify({ root: runtime, home: join(dir.data, "hh") }));
    const descriptor = await new HermesAdapter({ homeDir: dir.home, dataDir: dir.data, env: { PATH: dir.bin }, platform: "linux" }).describe();
    assert.equal(descriptor.installed, true);
    assert.match(descriptor.detection?.reason ?? "", /python3/);
  });

  it("中文加空格路径下探测和手选都通", { skip: !posix }, async () => {
    const dir = scratch("a1011-中文 路径-");
    exe(join(dir.bin, "agy"));
    const agy = await new AntigravityAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: dir.bin, platform: "linux" }).describe();
    assert.equal(agy.installed, true);
    assert.match(agy.detection?.path ?? "", /中文 路径/);
  });
});

describe("A10 Windows 形态防回归", () => {
  it("PATH 认 .exe/.cmd/.bat 且大小写不敏感，严格同名", async () => {
    const dir = scratch();
    file(join(dir.bin, "cc-haha.cmd"));
    file(join(dir.bin, "Claude.CMD"));
    file(join(dir.bin, "codex.bat"));
    const claude = await new ClaudeCodeAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: dir.bin, platform: "win32" }).describe();
    assert.equal(claude.installed, true);
    assert.match(claude.detection?.path ?? "", /Claude\.CMD$/);
    const codex = await new CodexAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: dir.bin, platform: "win32" }).describe();
    assert.equal(codex.installed, true);
  });

  it("agy 的 Windows 默认位置和 npm 的 APPDATA 布局", async () => {
    const dir = scratch();
    const local = join(dir.root, "Local");
    file(join(local, "agy", "bin", "agy.exe"));
    const agy = await new AntigravityAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: "",
      env: { LOCALAPPDATA: local },
      platform: "win32",
    }).describe();
    assert.equal(agy.detection?.source, "default_location");

    const appData = join(dir.root, "Roaming");
    writeRealisticSlot(join(appData, "npm"), "@openai/codex", "0.179.0", "win32");
    const codex = await new CodexAdapter({
      homeDir: dir.home,
      dataDir: dir.data,
      envPath: "",
      env: { APPDATA: appData },
      platform: "win32",
    }).describe();
    assert.equal(codex.installed, true);
    assert.equal(codex.version, "0.179.0");
  });

  it("显式配置写错不悄悄回退到 PATH 上那份", async () => {
    const dir = scratch();
    file(join(dir.bin, "claude.cmd"));
    file(join(dir.data, "harness", "claude-code", "config.json"), JSON.stringify({ exe: join(dir.bin, "missing.exe") }));
    const descriptor = await new ClaudeCodeAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: dir.bin, platform: "win32" }).describe();
    assert.equal(descriptor.installed, false);
  });
});

describe("A10 受保护路径与 DSH", () => {
  it("classifyHomePath 三分", () => {
    const dir = scratch();
    assert.equal(classifyHomePath(join(dir.data, "x"), dir.data, dir.home).kind, "managed");
    assert.equal(classifyHomePath(join(dir.home, ".minimax"), dir.data, dir.home).kind, "protected");
    assert.equal(classifyHomePath(join(dir.root, "elsewhere"), dir.data, dir.home).kind, "external");
  });

  it("mcode data_dir 指回 ~/.minimax 默认拒绝，显式同意才放行并标注", async () => {
    const dir = scratch();
    const root = join(dir.root, "m");
    writeRealisticSlot(root, "@minimax-ai/code", "0.8.9");
    const config = (extra: Record<string, unknown>) =>
      file(join(dir.data, "harness", "mcode", "config.json"), JSON.stringify({ root, data_dir: join(dir.home, ".minimax"), ...extra }));
    config({});
    const blocked = await new McodeAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: "" }).describe();
    assert.equal(blocked.availability, "blocked");
    assert.match(blocked.unavailable_reason ?? "", /真实目录/);
    config({ allow_external_home: true });
    const allowed = await new McodeAdapter({ homeDir: dir.home, dataDir: dir.data, envPath: "" }).describe();
    assert.notEqual(allowed.availability, "blocked");
    assert.equal(allowed.detection?.external_home, true);
  });

  it("DSH 槽位 home 指回 ~/.dsh 被拒，startup.js 缺失不再误判", async () => {
    const dir = scratch();
    const root = slotRoot(dir.data, "dsh", "good");
    writeRealisticSlot(root, "@deepseek-ai/dsh", "0.2.2-rc.5");
    writeSlots(dir.data, "dsh", [
      { id: "good", root, home: join(dir.home, ".dsh"), defaultProfile: "headless", version: "0.2.2-rc.5" },
    ]);
    const descriptor = await new DshAdapter({ dataDir: dir.data, homeDir: dir.home, envPath: "" }).describe();
    assert.equal(descriptor.installed, false);
    assert.match(descriptor.detection?.reason ?? "", /真实目录/);

    // startup.js 缺失：detected 必须是 false，不能把好槽位判成无 --json。
    rmSync(join(root, "node_modules", "@deepseek-ai", "dsh-headless", "lib", "startup.js"));
    assert.equal(detectDshCapabilities(root).detected, false);
  });

  it("没槽位时 DSH 也报告全局那份在哪", { skip: !posix }, async () => {
    const dir = scratch();
    const prefix = join(dir.root, "g");
    mkdirSync(join(prefix, "bin"), { recursive: true });
    writeRealisticSlot(join(prefix, "lib"), "@deepseek-ai/dsh", "0.2.2-rc.5");
    const descriptor = await new DshAdapter({ dataDir: dir.data, homeDir: dir.home, envPath: join(prefix, "bin"), platform: "linux" }).describe();
    assert.equal(descriptor.installed, false);
    assert.equal(descriptor.detection?.source, "global_npm");
    assert.match(descriptor.detection?.reason ?? "", /登记成槽位/);
  });
});

describe("A10/A11 engines", () => {
  it("真实范围逐条判（BUG-A10-2 的两条）", () => {
    assert.equal(nodeEnginesVerdict("v24.15.0", "^24.22.3 || >=26.13.1").ok, false);
    assert.equal(nodeEnginesVerdict("v24.22.1", "^24.22.3 || >=26.13.1").ok, false);
    assert.equal(nodeEnginesVerdict("v24.22.3", "^24.22.3 || >=26.13.1").ok, true);
    assert.equal(nodeEnginesVerdict("v25.1.0", "^24.22.3 || >=26.13.1").ok, false);
    assert.equal(nodeEnginesVerdict("v26.13.1", "^24.22.3 || >=26.13.1").ok, true);
    assert.equal(nodeEnginesVerdict("v27.0.0", ">=22.19 <23 || >=24 <27").ok, false);
    assert.equal(nodeEnginesVerdict("v22.19.0", ">=22.19 <23 || >=24 <27").ok, true);
    assert.equal(nodeEnginesVerdict("v24.0.0", ">=24").ok, true);
    assert.equal(nodeEnginesVerdict("v24.0.0", null).ok, null);
    assert.equal(nodeEnginesVerdict("v24.0.0", "24 - 26").ok, null); // 认不出的不猜
    assert.ok(bundledNodeVerdicts("v27.0.0").some((v) => v.harness === "mcode" && v.ok === false));
    assert.ok(bundledNodeVerdicts("v26.13.1").every((v) => v.ok === true));
  });

  it("随包 npm 两种布局都找得到", () => {
    const dir = scratch();
    const win = join(dir.root, "win");
    file(join(win, "node_modules", "npm", "bin", "npm-cli.js"));
    assert.match(findBundledNpmForTest(join(win, "node.exe")) ?? "", /npm-cli\.js$/);
    const linux = join(dir.root, "linux");
    file(join(linux, "lib", "node_modules", "npm", "bin", "npm-cli.js"));
    assert.match(findBundledNpmForTest(join(linux, "node")) ?? "", /npm-cli\.js$/);
    const official = join(dir.root, "official");
    file(join(official, "lib", "node_modules", "npm", "bin", "npm-cli.js"));
    assert.match(findBundledNpmForTest(join(official, "bin", "node")) ?? "", /npm-cli\.js$/);
    assert.equal(findBundledNpmForTest(join(dir.root, "bare", "node")), null);
  });
});

/* ── 安装引擎 ─────────────────────────────────────────────────────────── */

class FakeChild extends EventEmitter implements SpawnedProcess {
  stdout = new Readable({ read() {} });
  stderr = new Readable({ read() {} });
  pid = 123;
  kill(): boolean {
    this.emit("exit", null);
    return true;
  }
}

function registry(versions: Record<string, unknown>) {
  return async () => ({
    ok: true,
    status: 200,
    json: async () => ({ "dist-tags": { latest: Object.keys(versions).at(-1) }, versions }),
  });
}

function center(dir: string, overrides: Record<string, unknown> = {}, versions: Record<string, unknown> = { "1.2.0": {} }) {
  const store = new Store(dir);
  const reg = new AdapterRegistry();
  for (const adapter of defaultAdapters(dir)) reg.register(adapter);
  const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const install = new InstallCenter(store, reg, {
    dataDir: dir,
    fetchImpl: registry(versions) as unknown as typeof fetch,
    spawnImpl: (_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      calls.push({ args, env: options.env });
      const child = new FakeChild();
      const prefix = args[args.indexOf("--prefix") + 1] ?? "";
      const spec = args.at(-1) ?? "";
      const cut = spec.lastIndexOf("@");
      setImmediate(() => {
        writeRealisticSlot(prefix, spec.slice(0, cut), spec.slice(cut + 1));
        child.emit("exit", 0);
      });
      return child;
    },
    statfsImpl: () => ({ bavail: 10_000_000, bsize: 4096 }),
    probeImpl: okProbe,
    ...overrides,
  });
  return { store, install, calls };
}

async function settle(install: InstallCenter, id: string) {
  for (let i = 0; i < 200; i += 1) {
    const job = install.getJob(id);
    if (["succeeded", "failed", "cancelled"].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return install.getJob(id);
}

describe("A11 安装预检与校验", () => {
  it("engines 不满足装前就拒，显式同意才试", async () => {
    const dir = scratch();
    const { store, install } = center(dir.data, { nodeVersion: "v24.22.1" }, {
      "0.3.0-rc.4": { engines: { node: "^24.22.3 || >=26.13.1" }, dist: { unpackedSize: 1000 } },
    });
    await assert.rejects(() => install.createJob({ harness: "dsh", version: "0.3.0-rc.4" }), /跑不了/);
    const job = await install.createJob({ harness: "dsh", version: "0.3.0-rc.4", allow_incompatible: true });
    assert.equal((await settle(install, job.id)).status, "succeeded");
    store.close();
  });

  it("DSH 无 --json 的版本默认不装，版本信息带预检", async () => {
    const dir = scratch();
    const { store, install } = center(dir.data, {}, { "0.1.5-rc.3": {}, "0.2.2-rc.5": { engines: { node: ">=24.9.0" } } });
    assert.match(knownUnusable("dsh", "0.1.5-rc.3") ?? "", /--json/);
    assert.equal(knownUnusable("dsh", "0.1.6-alpha.1"), null);
    await assert.rejects(() => install.createJob({ harness: "dsh", version: "0.1.5-rc.3" }), /无头事件流/);
    const listed = await install.versions("dsh");
    assert.match(listed.version_info?.find((v) => v.version === "0.1.5-rc.3")?.note ?? "", /--json/);
    store.close();
  });

  it("磁盘按包估算，平台不对直接拒", async () => {
    const dir = scratch();
    const small = center(dir.data, { statfsImpl: () => ({ bavail: 100_000, bsize: 4096 }) }); // 约 400MB
    await assert.rejects(() => small.install.createJob({ harness: "dsh", version: "1.2.0" }), /估计要/);
    small.store.close();
    const dir2 = scratch();
    const wrong = center(dir2.data, { platform: "linux" }, { "1.2.0": { os: ["win32"] } });
    await assert.rejects(() => wrong.install.createJob({ harness: "codex", version: "1.2.0" }), /只支持/);
    wrong.store.close();
  });

  it("空壳过不了结构校验（mcode 缺绑定、claude 小文件、codex 缺原生包）", () => {
    const dir = scratch();
    const m = join(dir.root, "m");
    writeRealisticSlot(m, "@minimax-ai/code", "0.8.9");
    assert.equal(verifySlotStructure("mcode", m, "@minimax-ai/code", "0.8.9", process.platform).ok, true);
    rmSync(join(m, "node_modules", "better-sqlite3"), { recursive: true });
    const shell = verifySlotStructure("mcode", m, "@minimax-ai/code", "0.8.9", process.platform);
    assert.equal(shell.ok, false);
    assert.match(shell.checks.find((c) => !c.ok)?.detail ?? "", /空壳/);

    const c = join(dir.root, "c");
    writeRealisticSlot(c, "@anthropic-ai/claude-code", "2.1.353");
    writeFileSync(join(c, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"), "tiny");
    assert.equal(verifySlotStructure("claude-code", c, "@anthropic-ai/claude-code", "2.1.353", process.platform).ok, false);

    const x = join(dir.root, "x");
    writeRealisticSlot(x, "@openai/codex", "0.179.0");
    assert.equal(verifySlotStructure("codex", x, "@openai/codex", "0.179.0", process.platform).ok, true);
  });

  it("探针形态不对就报安装失败并清理半截槽位", async () => {
    const dir = scratch();
    const { store, install } = center(dir.data, {
      probeImpl: async () => ({ code: 1, output: "Error: native binding missing\n" }),
    });
    const job = await install.createJob({ harness: "mcode", version: "1.2.0" });
    const done = await settle(install, job.id);
    assert.equal(done.status, "failed");
    assert.match(done.error?.message ?? "", /跑不起来/);
    assert.equal(readSlots(dir.data, "mcode").length, 0);
    assert.equal(existsSync(slotRoot(dir.data, "mcode", job.slot_id)), false);
    store.close();
  });

  it("真探针跑 JS 入口，HOME 只指槽位", async () => {
    const dir = scratch();
    const home = join(dir.root, "home-slot");
    mkdirSync(home, { recursive: true });
    const cli = file(join(dir.root, "cli.js"), 'console.log("9.9.9 " + process.env.HOME);\n');
    const result = await probeSlot("mcode", cli, home, process.execPath);
    assert.equal(result.ok, true);
    assert.match(result.detail, /9\.9\.9/);
    assert.ok(result.detail.includes(home));
  });
});

describe("A11 槽位、锁定、更新雷达、手选", () => {
  it("升级装新槽位旧的原样，锁定后不提醒也不能删", async () => {
    const dir = scratch();
    const { store, install } = center(dir.data, {}, { "1.0.0": {}, "1.2.0": {} });
    const first = await install.createJob({ harness: "codex", version: "1.0.0" });
    assert.equal((await settle(install, first.id)).status, "succeeded");
    const marker = join(slotHome(dir.data, "codex", first.slot_id), "my-data.txt");
    writeFileSync(marker, "keep me");

    let updates = await install.updates();
    assert.equal(updates.find((u) => u.harness_id === "codex")?.update_available, true);
    // 雷达只看不动手：看完槽位还是一个。
    assert.equal(readSlots(dir.data, "codex").length, 1);

    const second = await install.createJob({ harness: "codex", version: "1.2.0" });
    assert.equal((await settle(install, second.id)).status, "succeeded");
    assert.notEqual(second.slot_id, first.slot_id);
    assert.equal(existsSync(marker), true); // 旧槽位数据原样

    install.lockSlot("codex", second.slot_id, true);
    assert.throws(() => install.deleteSlot("codex", second.slot_id, true), /锁定/);
    install.lockSlot("codex", first.slot_id, true);
    updates = await install.updates();
    assert.equal(updates.find((u) => u.harness_id === "codex")?.update_available, false);
    store.close();
  });

  it("手选目录登记槽位，手选入口写配置，坏路径说人话", { skip: !posix }, async () => {
    const dir = scratch();
    const { store, install } = center(dir.data);
    const global = join(dir.root, "g", "lib");
    writeRealisticSlot(global, "@deepseek-ai/dsh", "0.2.2-rc.5");
    const overview = await install.manualPath({ harness: "dsh", path: join(global, "node_modules", "@deepseek-ai", "dsh") });
    assert.equal(overview.harnesses.find((h) => h.harness_id === "dsh")?.slots.length, 1);
    // 槽位 home 在托管目录，不碰全局数据。
    assert.match(readSlots(dir.data, "dsh")[0]!.home, new RegExp(dir.data.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const agy = exe(join(dir.root, "somewhere", "agy"));
    const after = await install.manualPath({ harness: "antigravity", path: agy });
    assert.equal(after.harnesses.find((h) => h.harness_id === "antigravity")?.detection?.source, "config");
    await assert.rejects(() => install.manualPath({ harness: "antigravity", path: join(dir.root, "nope") }), /不存在/);
    const notExe = file(join(dir.root, "plain"));
    chmodSync(notExe, 0o644);
    await assert.rejects(() => install.manualPath({ harness: "antigravity", path: notExe }), /可执行权限/);
    store.close();
  });

  it("槽位 home 不空，安装脚本只在槽位沙箱跑", async () => {
    const dir = scratch();
    const { store, install, calls } = center(dir.data);
    const job = await install.createJob({ harness: "claude-code", version: "1.2.0" });
    assert.equal((await settle(install, job.id)).status, "succeeded");
    assert.equal(existsSync(join(slotHome(dir.data, "claude-code", job.slot_id), ".nexuscore-slot.json")), true);
    assert.equal(calls[0]!.args.includes("--ignore-scripts"), false);
    assert.equal(calls[0]!.env["HOME"], slotHome(dir.data, "claude-code", job.slot_id));
    store.close();
  });
});

describe("A10 环境诊断", () => {
  it("真数据：随包 Node 交集、代理脱敏、逐槽位兼容、磁盘", async () => {
    const dir = scratch();
    const root = slotRoot(dir.data, "dsh", "s1");
    writeRealisticSlot(root, "@deepseek-ai/dsh", "0.3.0-rc.4");
    const pkgPath = join(root, "node_modules", "@deepseek-ai", "dsh", "package.json");
    writeFileSync(pkgPath, JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.3.0-rc.4", bin: { dsh: "./lib/bin.js" }, engines: { node: "^24.22.3 || >=26.13.1" } }));
    writeSlots(dir.data, "dsh", [{ id: "s1", root, home: slotHome(dir.data, "dsh", "s1"), defaultProfile: "headless", version: "0.3.0-rc.4" }]);

    const reg = new AdapterRegistry();
    for (const adapter of defaultAdapters(dir.data)) reg.register(adapter);
    const diagnostics = await environmentDiagnostics(reg, {
      dataDir: dir.data,
      nodeVersion: "v24.22.1",
      env: { PATH: process.env["PATH"] ?? "", HTTPS_PROXY: "http://user:secret@127.0.0.1:7890" },
      statfsImpl: () => ({ bavail: 1000, bsize: 4096 }),
    });
    const byId = new Map(diagnostics.checks.map((check) => [check.id, check]));
    assert.equal(byId.get("bundled_node")?.status, "error");
    assert.match(byId.get("bundled_node")?.fix ?? "", /dsh/);
    assert.equal(byId.get("disk")?.status, "error");
    assert.equal(byId.get("data_dir")?.status, "ok");
    assert.equal(/secret/.test(JSON.stringify(diagnostics)), false);
    assert.equal(diagnostics.slots[0]?.compatible, false);
    assert.ok(diagnostics.harnesses.length >= 7);
    assert.deepEqual(redactProxy("not a url"), { text: "配了但不是合法 URL", broken: true });
  });

  it("故意弄坏：无 Python、代理写错、PATH 空", async () => {
    const dir = scratch();
    const reg = new AdapterRegistry();
    const diagnostics = await environmentDiagnostics(reg, {
      dataDir: dir.data,
      env: { PATH: "", HTTPS_PROXY: "::bad" },
      runVersion: () => null,
    });
    const byId = new Map(diagnostics.checks.map((check) => [check.id, check]));
    assert.equal(byId.get("python")?.status, "warn");
    assert.match(byId.get("python")?.fix ?? "", /Python 3/);
    assert.equal(byId.get("proxy")?.status, "error");
    assert.equal(byId.get("path")?.status, "error");
  });
});

void delimiter;
