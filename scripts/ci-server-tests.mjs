#!/usr/bin/env node
// CI 专用：server 测试分片跑，一片一步、各带超时。
//
// 为什么分：2026-12-21 的 Windows 门禁整 job 跑满 45 分钟被取消，
// `pnpm check` 是一整步，光看状态只知道「没跑完」，不知道卡在哪一套、
// 更不知道是真慢还是某条挂住。日志当时没拿到批准，所以让状态本身说话：
// 每片是一个 step，哪片超时、哪片红，状态页上直接看得见。
//
// 分法按「哪类东西最可能在 Windows 上挂」切，不是平均切：
//   cli        一个文件真 spawn 两百多个 CLI 子进程加一个分离的服务端
//   backup     ZIP、签名、恢复时换 SQLite 文件（Windows 上开着的文件换不动）
//   isolation  真 git worktree、真跑验收命令（shell 的孙进程握着管道）
//   install    探测外部工具、槽位、诊断（execFileSync 探版本）
//   process    真进程独立运行、工具桥 MCP 子进程、探针形态的适配器取消
//   rest-N/M   剩下的按文件名连续切，覆盖不许有洞（--list 会验）
//
// 本地 `pnpm check` 不走这里，还是整套一条命令；这里只决定 CI 怎么切，
// 跑的还是同一批编译产物（apps/server/dist-test，前置编译是单独一步）。
//
// 用法：
//   node scripts/ci-server-tests.mjs cli
//   node scripts/ci-server-tests.mjs rest-2/4
//   node scripts/ci-server-tests.mjs --list   # 列全部分片并验覆盖无洞无重

import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TEST_DIR = join(ROOT, "apps", "server", "dist-test", "test");

/** 具名片：顺序就是认领顺序，一个文件只进一片。 */
const NAMED = [
  ["cli", (name) => name === "cli.test.js"],
  ["backup", (name) => name.startsWith("backup-")],
  [
    "isolation",
    (name) =>
      name.startsWith("b67-") ||
      name === "isolation.test.js" ||
      name === "m4-isolation.test.js" ||
      name.startsWith("harness-isolation"),
  ],
  [
    "install",
    (name) =>
      name.startsWith("a10-a11-") ||
      name.startsWith("install-") ||
      name === "honest-state-a1.test.js" ||
      name === "dsh-capabilities.test.js",
  ],
  [
    "process",
    (name) =>
      name === "runtime-standalone.test.js" ||
      name === "a8-tool-bridge.test.js" ||
      name === "a6-auth.test.js" ||
      name === "ws.test.js" ||
      name === "persist.test.js" ||
      // 第七阶段故障注入：真 SIGKILL 子进程，和 process 片同类风险。
      // 屏障同步不靠 sleep，本地整套约 3.5 秒，不拖门禁。
      name === "d10-fault-injection.test.js",
  ],
];

function allFiles() {
  let names;
  try {
    // 递归找，和 package.json 的 dist-test/test/**/*.test.js 同口径；
    // 以后有人加子目录测试，这里不许悄悄漏掉。
    names = readdirSync(TEST_DIR, { recursive: true })
      .map((name) => String(name).split("\\").join("/"))
      .filter((name) => name.endsWith(".test.js"))
      .sort();
  } catch {
    console.error(`[FAIL] ${TEST_DIR} 不存在。编译那一步没跑成，分片无从谈起。`);
    process.exit(1);
  }
  if (names.length === 0) {
    console.error(`[FAIL] ${TEST_DIR} 里没有测试文件，编译产物是空的。`);
    process.exit(1);
  }
  return names;
}

function partition(names, restCount) {
  const shards = new Map();
  const rest = [];
  for (const name of names) {
      const base = name.split("/").pop() ?? name;
    const named = NAMED.find(([, match]) => match(base));
    if (named) {
      const list = shards.get(named[0]) ?? [];
      list.push(name);
      shards.set(named[0], list);
    } else {
      rest.push(name);
    }
  }
  // 连续切而不是轮转：卡在 rest-3/4 就知道是文件名那一段，不用回头算模。
  const size = Math.ceil(rest.length / restCount);
  for (let i = 0; i < restCount; i += 1) {
    shards.set(`rest-${i + 1}/${restCount}`, rest.slice(i * size, (i + 1) * size));
  }
  return shards;
}

const arg = process.argv[2] ?? "";
const restMatch = /^rest-(\d+)\/(\d+)$/.exec(arg);
const restCount = restMatch ? Number(restMatch[2]) : 4;
const names = allFiles();
const shards = partition(names, restCount);

if (arg === "--list") {
  const seen = [];
  for (const [shard, files] of shards) {
    console.log(`${shard} (${files.length}): ${files.join(" ")}`);
    seen.push(...files);
  }
  const unique = new Set(seen);
  if (seen.length !== names.length || unique.size !== names.length) {
    console.error(`[FAIL] 分片覆盖有洞或重叠：共 ${names.length} 个文件，分片合计 ${seen.length}、去重 ${unique.size}。`);
    process.exit(1);
  }
  console.log(`覆盖完整：${names.length} 个文件，每片不重不漏。`);
  process.exit(0);
}

// 也可以直接点名一个文件（a4-providers.test.js）：某片挂住时，
// 诊断 workflow 把那片拆成一文件一步，不用改分片定义。
const files = shards.get(arg) ?? (names.includes(arg) ? [arg] : undefined);
if (!files) {
  console.error(`[FAIL] 不认识的分片或文件「${arg}」。分片有的是：${[...shards.keys()].join("、")}，或 --list。`);
  process.exit(2);
}
if (files.length === 0) {
  console.error(`[FAIL] 分片 ${arg} 是空的。空片绿着过去等于悄悄少跑测试。`);
  process.exit(1);
}

console.log(`server 分片 ${arg}：${files.length} 个文件`);
for (const file of files) console.log(`  ${file}`);

// 直接 spawn node --test，不经 shell：Windows 上 glob 和引号都少一层解释。
// 不加 --test-force-exit：进程不退本身就是要抓的 bug，强退等于把证据毁了，
// 步级超时会把这一片判红并指名。
const child = spawn(process.execPath, ["--test", ...files.map((file) => join(TEST_DIR, file))], {
  cwd: join(ROOT, "apps", "server"),
  stdio: ["inherit", "pipe", "pipe"],
});
// 边透传边留一份：红了的时候把失败的测试名和断言摘要打成 GitHub
// annotation，状态 API 就能读到，不用为了知道哪条红去拉完整日志。
let captured = "";
for (const [stream, out] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
  stream.on("data", (chunk) => { out.write(chunk); captured = (captured + chunk).slice(-2_000_000); });
}
function annotateFailures() {
  if (!process.env.GITHUB_ACTIONS) return;
  const clean = captured.replace(/\x1b\[[0-9;]*m/g, "");
  const lines = clean.split(/\r?\n/);
  const picks = [];
  for (let i = 0; i < lines.length && picks.length < 12; i += 1) {
    if (/^\s*(✖|not ok)/.test(lines[i]) && !/failing tests/i.test(lines[i])) {
      picks.push(lines.slice(i, i + 14).join(" | ").slice(0, 900));
    }
  }
  if (picks.length === 0) picks.push(lines.slice(-20).join(" | ").slice(0, 900));
  for (const pick of picks) {
    console.log(`::error title=${arg} 失败::${pick.replace(/%/g, "%25").replace(/\r/g, " ").replace(/\n/g, " ")}`);
  }
}
child.once("error", (error) => {
  console.error(`[FAIL] 起不了 node --test：${error.message}`);
  process.exit(1);
});
child.once("close", (code, signal) => {
  if (signal) {
    console.error(`[FAIL] 分片 ${arg} 被信号 ${signal} 结束。`);
    process.exit(1);
  }
  if (code !== 0) annotateFailures();
  process.exit(code ?? 1);
});
