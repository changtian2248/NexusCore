/**
 * 装后校验真校验（A11）。
 *
 * 以前装完只看 package.json 的版本号，`--ignore-scripts` 装出的空壳
 * 照样报成功：mcode 缺 better-sqlite3 的原生绑定（A2 实测 exec 直接
 * 退 4），claude-code 的原生二进制靠 postinstall 落地。现在逐家查
 * 结构特征，再跑一次零成本探针（`--version`，A2 七家都录过形态：
 * 退 0 且有输出），探针在槽位自己的 home 里跑、无凭据、env 白名单。
 * 哪一步不过就报安装失败并清理半截槽位，不许报成功。
 */

import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { assembleChildEnv } from "../adapters/child-env.js";
import { isExecutableFile } from "../adapters/common/detect.js";
import { killTree, markRealChild, type ChildLike } from "../adapters/common/process.js";
import { checkNpmPackage } from "./slots.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";

export interface VerifyResult {
  ok: boolean;
  /** 逐项结论，给安装日志和失败信息用。 */
  checks: { name: string; ok: boolean; detail: string }[];
  /** 校验过的入口（JS 或原生），失败时也尽量给。 */
  binPath: string | null;
}

export type ProbeImpl = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ code: number | null; output: string }>;

function statOf(path: string): { isFile(): boolean; size: number; mode: number } | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/** node_modules 里找 better-sqlite3 的原生绑定（mcode 空壳的判据）。 */
function findNativeBinding(root: string): string | null {
  const direct = join(root, "node_modules", "better-sqlite3", "build", "Release", "better_sqlite3.node");
  if (statOf(direct)?.isFile()) return direct;
  // 布局可能嵌套，浅扫一层作用域目录，不做全树递归。
  const modules = join(root, "node_modules");
  let entries: string[] = [];
  try {
    entries = readdirSync(modules);
  } catch {
    return null;
  }
  for (const entry of entries) {
    const candidate = join(modules, entry, "node_modules", "better-sqlite3", "build", "Release", "better_sqlite3.node");
    if (statOf(candidate)?.isFile()) return candidate;
  }
  return null;
}

/** codex 的平台原生包（兄弟目录 @openai/codex-<platform>-<arch>/vendor/...）。 */
function findCodexNative(root: string, platform: NodeJS.Platform): string | null {
  const scope = join(root, "node_modules", "@openai");
  const prefix = platform === "win32" ? "codex-win32-" : platform === "darwin" ? "codex-darwin-" : "codex-linux-";
  const exeName = platform === "win32" ? "codex.exe" : "codex";
  let entries: string[] = [];
  try {
    entries = readdirSync(scope);
  } catch {
    return null;
  }
  for (const entry of entries.filter((name) => name.startsWith(prefix))) {
    const vendor = join(scope, entry, "vendor");
    let triples: string[] = [];
    try {
      triples = readdirSync(vendor);
    } catch {
      continue;
    }
    for (const triple of triples) {
      const exe = join(vendor, triple, "bin", exeName);
      if (statOf(exe)?.isFile()) return exe;
    }
  }
  return null;
}

/**
 * 结构校验（不执行任何东西）。`expectedVersion` 给了就必须对上。
 * 判据全部来自 A2 的真实安装布局，不是猜的。
 */
export function verifySlotStructure(
  harness: string,
  root: string,
  pkgName: string,
  expectedVersion: string | undefined,
  platform: NodeJS.Platform,
): VerifyResult {
  const checks: VerifyResult["checks"] = [];
  const add = (name: string, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail });
  };
  const pkg = checkNpmPackage(root, pkgName, expectedVersion);
  if (!pkg) {
    add("package", false, localized(loc(`包 ${pkgName}${expectedVersion ? `@${expectedVersion}` : ""} 不在槽位里，或者版本/入口对不上`, `Package ${pkgName}${expectedVersion ? `@${expectedVersion}` : ""} isn't in the slot, or its version/entry point doesn't match`)));
    return { ok: false, checks, binPath: null };
  }
  add("package", true, localized(loc(`${pkgName}@${pkg.version}，入口 ${pkg.binPath}`, `${pkgName}@${pkg.version}, entry point ${pkg.binPath}`)));
  const bin = statOf(pkg.binPath);
  add("entry", bin?.isFile() === true && bin.size > 0, bin ? localized(loc(`入口 ${bin.size} 字节`, `Entry point is ${bin.size} bytes`)) : localized(loc("入口不存在", "The entry point doesn't exist")));

  if (harness === "claude-code") {
    // A2：bin/claude.exe 是 postinstall 落地的原生二进制（Linux 上也叫
    // 这个名字，324MB）。小文件或没可执行位就是空壳。
    const native = bin !== null && bin.size >= 1024 * 1024;
    add("native_binary", native, native ? localized(loc("原生二进制在", "The native binary is there")) : localized(loc("入口太小，不像原生二进制——postinstall 多半没跑成", "The entry point is too small to be a native binary — postinstall probably didn't run")));
    if (platform !== "win32") {
      add("executable", isExecutableFile(pkg.binPath, platform), localized(loc("入口的可执行位", "The entry point's executable bit")));
    }
  } else if (harness === "mcode") {
    const binding = findNativeBinding(root);
    add(
      "native_binding",
      binding !== null,
      binding ? localized(loc("better-sqlite3 原生绑定在", "The better-sqlite3 native binding is there")) : localized(loc("缺 better-sqlite3 原生绑定，这是 --ignore-scripts 装出的空壳（A2 实测 exec 退 4）", "The better-sqlite3 native binding is missing — this is the empty shell --ignore-scripts produces (A2 measured exec exiting 4)")),
    );
  } else if (harness === "codex") {
    const native = findCodexNative(root, platform);
    add(
      "native_binary",
      native !== null,
      native ? localized(loc(`平台原生包在（${native}）`, `The platform native package is there (${native})`)) : localized(loc("缺平台原生包（可选依赖没装上），codex.js 跑起来也会报错", "The platform native package is missing (the optional dependency didn't install), so codex.js would error at runtime too")),
    );
  } else if (harness === "dsh") {
    const headless = join(root, "node_modules", "@deepseek-ai", "dsh-headless", "package.json");
    const nested = join(root, "node_modules", "@deepseek-ai", "dsh", "node_modules", "@deepseek-ai", "dsh-headless", "package.json");
    const ok = statOf(headless)?.isFile() === true || statOf(nested)?.isFile() === true;
    add("headless", ok, ok ? localized(loc("dsh-headless 包在", "The dsh-headless package is there")) : localized(loc("缺 dsh-headless 包，无头事件流跑不了", "The dsh-headless package is missing, so the headless event stream can't run")));
  }
  return { ok: checks.every((check) => check.ok), checks, binPath: pkg.binPath };
}

/** 默认探针：真跑一次，超时杀掉，输出截断。 */
export const defaultProbe: ProbeImpl = (command, args, options) =>
  new Promise((resolve) => {
    let output = "";
    let settled = false;
    const done = (code: number | null): void => {
      if (settled) return;
      settled = true;
      resolve({ code, output: output.slice(0, 2000) });
    };
    let child: ReturnType<typeof nodeSpawn>;
    try {
      child = nodeSpawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      markRealChild(child);
    } catch (error) {
      output = error instanceof Error ? error.message : String(error);
      done(null);
      return;
    }
    const timer = setTimeout(() => {
      // 整树杀再掐管道：.cmd 垫片死了、真进程还握着 stdout 的话，
      // Promise 虽然回来了，管道会把整个服务端进程吊着不退。
      killTree(child as unknown as ChildLike, process.platform);
      child.stdout?.destroy();
      child.stderr?.destroy();
      done(null);
    }, options.timeoutMs);
    const append = (chunk: unknown): void => {
      if (output.length >= 2000) return;
      output += String(chunk).slice(0, 2000 - output.length);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.once("error", (error) => {
      clearTimeout(timer);
      append(error.message);
      done(null);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      done(code);
    });
  });

/**
 * 零成本探针：槽位入口跑 `--version`。HOME 和各家数据目录全指槽位
 * home，env 过白名单，所以它碰不到用户真实目录，也没有凭据可用。
 * A2 录过的形态是退 0 且 stdout 有版本；形态不对就判安装失败。
 */
export async function probeSlot(
  harness: string,
  binPath: string,
  home: string,
  nodePath: string,
  probe: ProbeImpl = defaultProbe,
): Promise<{ ok: boolean; detail: string }> {
  const isJs = /\.(?:c|m)?js$/i.test(binPath);
  const command = isJs ? nodePath : binPath;
  const args = isJs ? [binPath, "--version"] : ["--version"];
  const env = assembleChildEnv({
    injected: {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_CACHE_HOME: join(home, ".cache"),
      CLAUDE_CONFIG_DIR: home,
      CODEX_HOME: home,
      DSH_HOME: home,
      MINIMAX_DATA_DIR: home,
      DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      NO_COLOR: "1",
      PATH: [dirname(nodePath), process.env["PATH"] ?? ""].filter(Boolean).join(delimiter),
    },
  });
  const result = await probe(command, args, { cwd: home, env, timeoutMs: 60_000 });
  const lines = result.output.trim().split(/\r?\n/).filter((line) => line.trim() !== "");
  // codex 会先打一行 PATH 别名警告，版本在后面；挑带版本号的那行。
  const firstLine = (lines.find((line) => /\d+\.\d+\.\d+/.test(line) && !/^WARNING/i.test(line)) ?? lines[0] ?? "").slice(0, 160);
  if (result.code === 0 && firstLine !== "") {
    return { ok: true, detail: localized(loc(`${harness} --version 退 0：${firstLine}`, `${harness} --version exited 0: ${firstLine}`)) };
  }
  return {
    ok: false,
    detail: localized(loc(`${harness} --version 形态不对（退出码 ${result.code ?? "超时/起不来"}${firstLine ? `，输出：${firstLine}` : "，没输出"}）`, `${harness} --version has the wrong shape (exit code ${result.code ?? "timed out / wouldn't start"}${firstLine ? `, output: ${firstLine}` : ", no output"})`)),
  };
}

/**
 * A11：随包 npm 在哪。官方布局两种：Windows 是 node.exe 旁边的
 * node_modules/npm，Linux/macOS 是 ../lib/node_modules/npm。旧代码只
 * 拼了 Windows 那条，Linux 上永远找不到；打包又只复制 node 本身，
 * 干净机器点一键安装直接吃「找不到 npm」。打包脚本现在把 npm 按官方
 * 布局一起带上并断言，这里按同一份布局找。
 */
export function findBundledNpm(nodePath: string): string | null {
  const dir = dirname(nodePath);
  for (const candidate of [
    join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
    join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    join(dir, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

