#!/usr/bin/env node
// A19 一致性套件真档入口。默认只打印计划，不花一分钱。
//
// 真跑要两个显式开关：--run 和 --budget-output-tokens <上限>。
// 骨架本身复用阶段五/六已经真跑过的脚本（读+写、暗号续接、真取消、
// 重启恢复、工具桥），不重写一份没验过的。凭据由那些脚本按原规矩
// 从 ~/.nexuscore-secrets 读进子进程，不进 argv、不进证据。
//
// 跑完之后：把新证据 JSON 审一遍（密钥扫描命中必须为空）、在
// apps/server/src/conformance/cells.ts 建格或更新版本、跑离线档。
// Hermes 这次记得记版本号，上次没记，版本失效对它不生效。
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const run = args.includes("--run");
const budgetAt = args.indexOf("--budget-output-tokens");
const budget = budgetAt >= 0 ? Number(args[budgetAt + 1]) : null;
const suite = args.includes("--claude") ? "stage5-claude-real.mjs" : "stage6-adapters-real.mjs";

console.log(`真档骨架：scripts/adapters/${suite}`);
console.log("对端：MiniMax 国内端点 api.minimaxi.com / MiniMax-M3.1-Flash（真付费模型）");
console.log("阶段五/六实测量级：每家骨架输出 token 在数千到数万之间，输入因工具桥和续接显著更大。");
if (!run || !budget || !Number.isFinite(budget) || budget <= 0) {
  console.log("\n没跑。真跑请带：--run --budget-output-tokens <你批准的输出上限> [--claude]");
  console.log("如实说：上限目前是批准记录，骨架脚本还没接中途熔断。跑之前按家数估，跑完按收据记账。");
  process.exit(0);
}
console.log(`\n已批准输出上限 ${budget} token，开始真跑。超支风险在脚本收据里核对，别跑完不看。`);
const result = spawnSync(process.execPath, [join(ROOT, "scripts/adapters", suite)], {
  stdio: "inherit",
  env: { ...process.env, NEXUSCORE_CONFORMANCE_BUDGET_OUTPUT_TOKENS: String(budget) },
});
process.exit(result.status ?? 1);
