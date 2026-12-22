#!/usr/bin/env node
// D21 离线场景证据采集脚本（零模型费用，全部在仓库外临时目录跑真实服务端测试）。
// 注意：所有离线闭环均基于模拟执行器/隔离临时库/真实 SIGKILL，不冒充真实多模型端到端。
// 用法：node scripts/d21/run-offline.mjs <07|08|10|11|12|13|14|all>
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SERVER_DIR = join(ROOT, "apps/server");
const OUT_DIR = join(ROOT, "docs/evidence/d21");

const SCENARIOS = {
  "07": {
    file: "07-concurrency-faults.json",
    title: "并发与故障（离线故障注入 + 隔离与验收门）",
    peer_type: "simulated_executor_and_real_sigkill",
    tests: [
      "dist-test/test/b67-isolation-gate.test.js",
      "dist-test/test/b67-acceptance-command.test.js",
      "dist-test/test/d10-fault-injection.test.js",
    ],
    verdict: "simulated_pass",
    note: "离线隔离临时仓库 + 模拟执行器 + 真实 SIGKILL 崩溃恢复（唤醒冻结、死租约回收、工具幂等账 unknown、并发写锁/worktree 冲突、验收门打回）。",
    gaps: ["真实多模型并发写同一仓库冲突与断网恢复未在本离线脚本中执行"],
  },
  "08": {
    file: "08-budget-sharing-offline.json",
    title: "预算共享（离线并发预留 + 额度中心 + 既有真实 usage 样本对账）",
    peer_type: "offline_ledger_plus_existing_real_samples",
    tests: [
      "dist-test/test/b2-b3-budget-ledger.test.js",
      "dist-test/test/m4-budget.test.js",
      "dist-test/test/stage9-quota-center.test.js",
    ],
    verdict: "partial",
    note: "离线验证原子预留、额度池串联、未知不记零、普通会话入账、交互保留区排队、自批增额拒绝、冷却自动挂起与续跑；并附既有真实样本 cache 口径对账。",
    gaps: [
      "跨家 cache_read/cache_write 口径不同（已量化：claude-code/cc-haha/mcode/dsh 为 total=in+out+cache；hermes 为 input_includes_cache；antigravity cache_read=0 且 reasoning_tokens 含于 output_tokens）",
      "Codex 真实 usage 样本跳过（额度留给 Ember）",
    ],
  },
  "10": {
    file: "10-privacy-negative.json",
    title: "隐私与负向权限（离线服务层/文件层/UI 包沙箱/Linux bwrap）",
    peer_type: "offline_service_fs_and_linux_bwrap",
    tests: [
      "dist-test/test/c9-c1-privacy-identity.test.js",
      "dist-test/test/c2-execution-policy.test.js",
      "dist-test/test/security-stage6.test.js",
      "dist-test/test/stage8-process-sandbox.test.js",
      "dist-test/test/ui-pack-api.test.js",
    ],
    verdict: "simulated_pass",
    note: "离线验证跨项目/私有会话/无记忆审查员隔离拒绝、只读成员写入拒绝、假 Key 脱敏不入日志/索引/导出、UI 包调写接口被拒、Linux bubblewrap 进程级隔离金丝雀。",
    gaps: ["真实模型逐家负向越权探测（非 mock）尚未覆盖全部 7 家"],
  },
  "11": {
    file: "11-mission-multicycle-sim.json",
    title: "长期使命（模拟多周期闭环）",
    peer_type: "simulated_executor_multicycle",
    tests: [
      "dist-test/test/mission-b1112.test.js",
      "dist-test/test/mission-lifecycle.test.js",
      "dist-test/test/mission-executor.test.js",
      "dist-test/test/mission-worker.test.js",
    ],
    verdict: "simulated_pass",
    note: "模拟执行器多周期闭环：第二周期提示词含第一周期结果、审批回复回流、盲审强隔离或拒绝标独立、预算刷新唤醒。另有单周期真跑历史证据 docs/evidence/b1112-mission/b1112-mission-real.json。",
    gaps: ["多周期真实跨 Harness 长期无人值守运行未执行（待额度与托盘拍板）"],
  },
  "12": {
    file: "12-mission-authorization.json",
    title: "使命授权（离线越界拦截 + 统一审批 + 增额过期与部分批准 + 撤权即停）",
    peer_type: "simulated_executor_and_real_policy_engine",
    tests: [
      "dist-test/test/mission-authorization.test.js",
      "dist-test/test/policy-decisions.test.js",
      "dist-test/test/c2-execution-policy.test.js",
    ],
    verdict: "simulated_pass",
    note: "离线验证倾向与权限解耦、工具层越界动作进统一审批队列、批准执行/拒绝不执行、增额过期与部分批准、撤权即停。",
    gaps: ["真实模型触发越界审批仅 Claude Code 有单家证据（docs/evidence/a7-approvals/）"],
  },
  "13": {
    file: "13-tray-lifecycle-foundation.json",
    title: "托盘与重启（条件项：托盘等拍板；服务端退出地基已验）",
    peer_type: "real_child_process_lifecycle",
    tests: ["dist-test/test/stage8-b14-lifecycle.test.js"],
    verdict: "blocked_awaiting_decision",
    note: "B14 托盘与开机自启是否进核心等青柠拍板。服务端无托盘分支地基已完成：app.close() 干净退出无孤儿进程、重启后漏跑策略与去重、runtimePresence 诚实标注。详见 docs/B14_LIFECYCLE.md。",
    gaps: [
      "解锁条件 1：青柠拍板托盘/自启范围（进核心 vs 维持关窗口即停）",
      "解锁条件 2：若进核心，补托盘 UI 与 Windows 10/11 真机休眠/关机/自启组合矩阵",
    ],
  },
  "14": {
    file: "14-backup-restore.json",
    title: "备份与恢复（离线隔离目录：真 ZIP、Ed25519 签名、秘密强制加密、换机演练、回滚）",
    peer_type: "offline_isolated_dirs",
    tests: [
      "dist-test/test/backup-archive.test.js",
      "dist-test/test/backup-security.test.js",
      "dist-test/test/backup-service.test.js",
      "dist-test/test/backup-collect.test.js",
      "dist-test/test/stage8-migration-drill.test.js",
      "dist-test/test/stage9-upgrade-uninstall.test.js",
    ],
    verdict: "offline_pass",
    note: "真 ZIP + Ed25519 验签、含 Key 按实际内容强制密码、错密码/篡改/伪造拒绝、失败不破坏现库、恢复不自动开跑、双隔离目录完整换机迁移演练、v19→v22 升级与无损回滚。",
    gaps: ["跨 Windows ↔ Linux 真机换机迁移未实测"],
  },
};

function parseTap(text) {
  const get = (re) => {
    const m = text.match(re);
    return m ? Number(m[1]) : 0;
  };
  return {
    tests: get(/^# tests (\d+)$/m),
    suites: get(/^# suites (\d+)$/m),
    pass: get(/^# pass (\d+)$/m),
    fail: get(/^# fail (\d+)$/m),
    cancelled: get(/^# cancelled (\d+)$/m),
    skipped: get(/^# skipped (\d+)$/m),
    todo: get(/^# todo (\d+)$/m),
    duration_ms: (() => {
      const m = text.match(/^# duration_ms ([\d.]+)$/m);
      return m ? Number(m[1]) : null;
    })(),
  };
}

function usageReconciliation() {
  const files = [
    ["stage5-claude-and-cchaha", "docs/evidence/stage5-claude/stage5-real.json"],
    ["stage6-mcode-dsh-hermes", "docs/evidence/stage6-adapters/stage6-real.json"],
    ["c13-c14-minimax", "docs/evidence/c13-c14-minimax/result.json"],
    ["agy-2turn", "docs/evidence/stage8-real-chain/agy-2turn-result.json"],
    ["agy-bridge", "docs/evidence/stage8-real-chain/agy-bridge-result.json"],
  ];
  const samples = [];
  for (const [label, rel] of files) {
    try {
      const j = JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
      const items = Array.isArray(j.steps) && j.steps.some((s) => s?.usage)
        ? j.steps.filter((s) => s?.usage).map((s) => ({ name: s.step, ...s.usage, usage_source: s.usage.source }))
        : (j.receipts ?? j.accounting?.receipts ?? (j.final_usage_event ? [{ ...j.final_usage_event, usage_source: j.final_usage_event.source }] : []));
      let totalMismatch = 0;
      const cacheShapes = new Set();
      const perSample = [];
      for (const r of items) {
        if (r.usage_source !== "provider") continue;
        const inp = Number(r.input_tokens ?? 0);
        const out = Number(r.output_tokens ?? 0);
        const cr = Number(r.cache_read_tokens ?? 0);
        const cw = Number(r.cache_write_tokens ?? 0);
        const tot = Number(r.total_tokens ?? 0);
        const sumWithCache = inp + out + cr + cw;
        const sumNoCache = inp + out;
        let shape;
        if (tot === sumWithCache && tot !== sumNoCache) shape = "total=in+out+cache";
        else if (tot === sumNoCache && cr > 0) shape = "input_includes_cache(total=in+out)";
        else if (tot === sumNoCache) shape = "total=in+out(no_cache)";
        else {
          shape = `mismatch(${tot - sumWithCache})`;
          totalMismatch += 1;
        }
        cacheShapes.add(shape);
        if (r.name) perSample.push({ step: r.name, shape, input: inp, cache_read: cr, cache_write: cw, output: out, total: tot });
      }
      samples.push({
        label,
        source_file: rel,
        provider_samples: perSample.length || items.filter((r) => r.usage_source === "provider").length,
        cache_shapes: [...cacheShapes].sort(),
        total_formula_mismatches: totalMismatch,
        ...(perSample.length ? { details: perSample } : {}),
      });
    } catch (e) {
      samples.push({ label, source_file: rel, error: String(e) });
    }
  }
  return samples;
}

const target = process.argv[2] ?? "all";
const keys = target === "all" ? Object.keys(SCENARIOS) : [target];
mkdirSync(OUT_DIR, { recursive: true });
const gitHead = (spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout ?? "").trim() || "unknown";

let hadFailure = false;
for (const id of keys) {
  const spec = SCENARIOS[id];
  if (!spec) {
    console.error(`Unknown scenario: ${id}`);
    process.exit(2);
  }
  const tmp = mkdtempSync(join(tmpdir(), `nxc-d21-${id}-`));
  const started = Date.now();
  const perFile = [];
  let totals = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0 };
  let exitCode = 0;
  try {
    for (const testRel of spec.tests) {
      const res = spawnSync(process.execPath, ["--test", "--test-reporter=tap", testRel], {
        cwd: SERVER_DIR,
        env: { ...process.env, TMPDIR: tmp },
        encoding: "utf8",
      });
      const stats = parseTap(res.stdout ?? "");
      const skippedNames = [...(res.stdout ?? "").matchAll(/^ok \d+ - (.+?) # SKIP/gm)].map((m) => m[1]);
      perFile.push({
        file: `apps/server/${testRel}`,
        exit_code: res.status ?? -1,
        ...stats,
        ...(skippedNames.length ? { skipped_tests: skippedNames } : {}),
      });
      totals.tests += stats.tests;
      totals.pass += stats.pass;
      totals.fail += stats.fail;
      totals.cancelled += stats.cancelled;
      totals.skipped += stats.skipped;
      if ((res.status ?? 1) !== 0) {
        exitCode = res.status ?? 1;
        hadFailure = true;
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const out = {
    scenario: id,
    title: spec.title,
    date: new Date().toISOString(),
    git_head: gitHead,
    platform: `${process.platform}/${process.arch}`,
    node_version: process.version,
    peer_type: spec.peer_type,
    verdict: exitCode === 0 ? spec.verdict : "failed",
    exit_code: exitCode,
    duration_ms: Date.now() - started,
    totals,
    test_runs: perFile,
    ...(id === "08" ? { usage_samples_reconciliation: usageReconciliation() } : {}),
    note: spec.note,
    gaps: spec.gaps,
  };
  writeFileSync(join(OUT_DIR, spec.file), JSON.stringify(out, null, 2) + "\n");
  console.log(`D21-${id}: exit=${exitCode} verdict=${out.verdict} tests=${totals.tests} pass=${totals.pass} fail=${totals.fail} skipped=${totals.skipped} (${out.duration_ms}ms) -> docs/evidence/d21/${spec.file}`);
}

process.exit(hadFailure ? 1 : 0);
