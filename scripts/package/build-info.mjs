#!/usr/bin/env node
// D19 构建信息与旧产物防线，两个平台的打包脚本共用这一份，别各写各的。
//
//   node scripts/package/build-info.mjs write <输出文件> <平台标签>
//     把版本（读根 package.json，不再各脚本硬编码）、git commit、工作区
//     是否脏、构建时间、工具链版本写成 JSON，进安装包的
//     resources/build-info.json。服务端 / CLI / 关于页都读它。
//
//   node scripts/package/build-info.mjs stamp <产物目录>
//     真构建完（pnpm + cargo）后给产物盖章：commit + 工作区指纹。
//
//   node scripts/package/build-info.mjs verify-stamp <产物目录>
//     -SkipBuild 复用产物前验章。没章、或 commit/指纹跟当前工作区对不上，
//     直接拒绝打包。旧 exe 配新源码打成安装包这条通道以前是敞着的：
//     build-info 不记 commit，用户装的是哪份代码根本对不齐。
//
// 工作区指纹 = HEAD + `git diff HEAD` 的哈希 + 未跟踪文件清单。干净的 CI
// 里就是 commit 本身；本机脏着构建，改完代码再 -SkipBuild 也会被拦下。
// 没装 git 或不在仓库里：commit 记 null 并明说，不编。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const STAMP = ".nexuscore-build-stamp.json";

function run(command, args, opts = {}) {
  try {
    return execFileSync(command, args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

export function productVersion() {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
}

function workspaceFingerprint() {
  const commit = run("git", ["rev-parse", "HEAD"]);
  if (commit === null) return { commit: null, dirty: null, fingerprint: null };
  const diff = run("git", ["diff", "HEAD"]);
  const untracked = run("git", ["ls-files", "--others", "--exclude-standard"]);
  if (diff === null || untracked === null) {
    return { commit, dirty: null, fingerprint: null };
  }
  const dirty = diff !== "" || untracked !== "";
  if (dirty) {
    // 说清脏在哪，不然 CI 里 dirty=true 只能靠猜（第一跑就是这样）。
    const changed = run("git", ["diff", "--name-only", "HEAD"]) ?? "";
    const names = [...changed.split("\n"), ...untracked.split("\n")].filter(Boolean);
    console.log(`[build-info] workspace is dirty: ${names.slice(0, 20).join(", ")}${names.length > 20 ? ` (+${names.length - 20} more)` : ""}`);
  }
  const fingerprint = createHash("sha256")
    .update(commit).update("\0").update(diff).update("\0").update(untracked)
    .digest("hex");
  return { commit, dirty, fingerprint };
}

function toolchain() {
  const out = { node: process.version };
  const pnpm = run(process.platform === "win32" ? "pnpm.cmd" : "pnpm", ["-v"]);
  if (pnpm) out.pnpm = pnpm;
  const rustc = run("rustc", ["--version"]);
  if (rustc) out.rustc = rustc;
  const cargo = run("cargo", ["--version"]);
  if (cargo) out.cargo = cargo;
  return out;
}

const [command, target, platform] = process.argv.slice(2);
if (command === "write" && target) {
  const { commit, dirty } = workspaceFingerprint();
  const info = {
    version: productVersion(),
    commit,
    dirty,
    built_at: new Date().toISOString(),
    platform: platform ?? `${process.platform}-${process.arch}`,
    toolchain: toolchain(),
  };
  mkdirSync(dirname(resolve(target)), { recursive: true });
  writeFileSync(resolve(target), `${JSON.stringify(info, null, 2)}\n`);
  console.log(`[build-info] ${info.version} commit=${commit ?? "(no git)"} dirty=${dirty} -> ${target}`);
} else if (command === "stamp" && target) {
  const { commit, dirty, fingerprint } = workspaceFingerprint();
  mkdirSync(resolve(target), { recursive: true });
  writeFileSync(join(resolve(target), STAMP), `${JSON.stringify({ commit, dirty, fingerprint, stamped_at: new Date().toISOString() }, null, 2)}\n`);
  console.log(`[build-info] stamped ${target} commit=${commit ?? "(no git)"} dirty=${dirty}`);
} else if (command === "verify-stamp" && target) {
  const now = workspaceFingerprint();
  let stamp = null;
  try {
    stamp = JSON.parse(readFileSync(join(resolve(target), STAMP), "utf8"));
  } catch {
    console.error(`[build-info] ERROR: ${target} 里没有构建章（${STAMP}）。这些产物不是这套脚本真构建出来的，或者是旧版本留下的；拒绝拿来打包。先真构建一次（去掉 -SkipBuild，或 CI 里构建完跑 build-info.mjs stamp）。`);
    process.exit(1);
  }
  if (now.fingerprint === null || stamp.fingerprint !== now.fingerprint) {
    console.error(`[build-info] ERROR: 产物和当前源码对不上，拒绝打包。产物 commit=${stamp.commit} dirty=${stamp.dirty}（${stamp.stamped_at}），当前 commit=${now.commit} dirty=${now.dirty}。旧 exe 配新源码的安装包不许出门；真构建一次再打。`);
    process.exit(1);
  }
  console.log(`[build-info] stamp ok: commit=${now.commit} dirty=${now.dirty}`);
} else if (command === "version") {
  console.log(productVersion());
} else {
  console.error("usage: build-info.mjs write <file> [platform] | stamp <dir> | verify-stamp <dir> | version");
  process.exit(2);
}
