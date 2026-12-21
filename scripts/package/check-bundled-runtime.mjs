#!/usr/bin/env node
// A11 构建断言：产物里 node 和 npm 都在，且随包 Node 满足已知执行器的
// engines 交集。以前打包只复制 node 本身、只验主版本 ≥24，于是干净
// 机器一键安装直接吃「找不到 npm」，node 24.15 跑不了 dsh 0.3、
// node 27 跑不了 mcode 也没人拦。缺一样就构建失败，别把坏包发出去。
//
// 用法：node scripts/package/check-bundled-runtime.mjs <resources/node 目录> [node 可执行名]
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// Windows 上动态 import 不能吃 D:\... 绝对路径（ERR_UNSUPPORTED_ESM_URL_SCHEME，
// 2026-12-21 打包首跑当场撞上），必须转 file://。
const { bundledNodeVerdicts } = await import(
  pathToFileURL(join(root, "packages", "contracts", "dist", "engines.js")).href
);

const dir = process.argv[2];
if (!dir) {
  console.error("用法：check-bundled-runtime.mjs <resources/node 目录> [node 可执行名]");
  process.exit(2);
}
const exeName = process.argv[3] ?? (process.platform === "win32" ? "node.exe" : "node");
const nodeExe = join(dir, exeName);
const failures = [];

if (!existsSync(nodeExe)) failures.push(`随包 Node 不在：${nodeExe}`);

// 和服务端 findBundledNpm 同一份布局：Windows 在 node.exe 旁边，
// Linux/macOS 在 lib/node_modules（相对 resources/node 是 lib/...）。
const npmCandidates = [
  join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
  join(dir, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
];
const npmCli = npmCandidates.find((candidate) => existsSync(candidate));
if (!npmCli) {
  failures.push(
    `随包 npm 不在（找过 ${npmCandidates.join("、")}）。一键安装全靠它，干净机器上没有系统 Node 可借`,
  );
}

let version = null;
if (existsSync(nodeExe)) {
  try {
    version = execFileSync(nodeExe, ["-v"], { encoding: "utf8" }).trim();
  } catch (error) {
    failures.push(`随包 Node 跑不起来：${error.message}`);
  }
}
if (version) {
  for (const verdict of bundledNodeVerdicts(version)) {
    const mark = verdict.ok === true ? "✓" : verdict.ok === false ? "✗" : "?";
    console.log(`[bundled-runtime] ${mark} ${verdict.sample} 要 ${verdict.range} — ${verdict.detail["zh-CN"] ?? verdict.detail}`);
    if (verdict.ok === false) {
      failures.push(`随包 Node ${version} 满足不了 ${verdict.sample}（${verdict.range}）`);
    }
  }
}
if (npmCli && version) {
  try {
    const npmVersion = execFileSync(nodeExe, [npmCli, "--version"], { encoding: "utf8" }).trim();
    console.log(`[bundled-runtime] ✓ npm ${npmVersion}（${npmCli}）`);
  } catch (error) {
    failures.push(`随包 npm 跑不起来：${error.message}`);
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`[bundled-runtime] ERROR: ${failure}`);
  console.error(
    "[bundled-runtime] 换一个满足交集的 Node 再打包：目前 dsh 0.3 要 ^24.22.3 || >=26.13.1，mcode 要 <27，所以 24.22.3+ 的 24 线或 26.13.1+ 的 26 线可以，25 线和 27 都不行。",
  );
  process.exit(1);
}
console.log(`[bundled-runtime] 随包 Node ${version} + npm 都在，engines 交集满足`);
