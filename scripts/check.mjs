#!/usr/bin/env node
// D17：一条命令跑完全部检查（pnpm check），本地和 CI 用同一入口。
//
// 步骤和 CI 门禁 workflow 一一对应：typecheck -> 全部测试 -> 构建。
// 「全部测试」是四套：contracts、server、renderer（含 .tsx 组件测试）、
// gateway（pretest 先构建 renderer，它的第 8 条验真实 renderer/dist），
// 外加 scripts/probes 的录制器/快照守卫测试（A2 的，假进程离线跑；它不在
// workspace 包里，pnpm -r test 够不着，不单独接进来就又是一套没人跑的测试）。
// 任一步红就停并以非零退出，不攒着往下跑假装没事。
//
// 顺序为什么串行：contracts 的 dist 是 server/renderer 的类型来源，
// 干净副本上并行跑会抢 dist（旧的 pnpm -r typecheck 就是这么挂的）。
// 根脚本用 --workspace-concurrency=1 按拓扑顺序串行，各包自己的
// pre 钩子保证单独跑单个包时前置也齐。
//
// 用法：pnpm check [-- --smoke]   --smoke 在最后加跑跨平台 smoke。

import { spawnSync } from "node:child_process";

const withSmoke = process.argv.includes("--smoke");
const steps = [
  ["类型检查（contracts / server / renderer / gateway）", "pnpm typecheck"],
  ["全部测试（contracts / server / renderer 含组件 / gateway）", "pnpm test"],
  ["探针录制器与快照守卫测试（scripts/probes，假进程离线）", "node --test scripts/probes/probes.test.mjs"],
  ["构建（contracts / server / renderer / gateway）", "pnpm build"],
];
if (withSmoke) steps.push(["跨平台 smoke（真实后端 + Vite 代理 + 离线兜底）", "pnpm smoke"]);

const results = [];
for (const [name, command] of steps) {
  console.log(`\n===== ${name}\n$ ${command}`);
  const started = Date.now();
  // shell:true 让 win32 上的 pnpm.cmd 和 POSIX 上的 pnpm 都能直接跑。
  const result = spawnSync(command, { shell: true, stdio: "inherit" });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const ok = result.status === 0;
  results.push([name, ok, seconds]);
  if (!ok) {
    console.log(`\n[FAIL] ${name}（${seconds}s，退出码 ${result.status ?? "信号 " + result.signal}）`);
    break;
  }
}

console.log("\n===== check 汇总");
for (const [name, ok, seconds] of results) {
  console.log(`  ${ok ? "[PASS]" : "[FAIL]"} ${name} — ${seconds}s`);
}
const failed = results.some(([, ok]) => !ok);
if (failed) {
  console.log("\n红了就是红了：上面的输出里有具体哪一套、哪一条。");
  process.exit(1);
}
console.log("\n全绿。各套的通过数看上面各自的输出，别只报一个总数（见 docs/CI.md）。");
