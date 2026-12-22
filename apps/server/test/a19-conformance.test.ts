/**
 * A19+D18 一致性套件（CI 档）：录制回放 + 证据对账 + 版本失效。
 *
 * 三档分工写在 docs/CONFORMANCE.md：这里是进 pnpm check 的离线档，
 * 秒级跑完。真档（真模型骨架）显式触发、事先报额度和上限，
 * scripts/conformance/real.mjs 是入口，这条线没跑付费真档。
 *
 * 套件不能循环论证：回放喂的是 A2 的原始 stdout/stderr，分类器
 * 真解析；证据对账读步骤状态本身，不是读矩阵的 reason 再点头。
 * 负例也在：把取消步骤的状态改坏，对账必须红——套件抓不住
 * 改坏的证据，它就没有存在价值。
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CAPABILITY_MATRIX } from "@nexuscore/contracts";
import { classifyFailure } from "../src/adapters/common/errors.js";
import { CONFORMANCE_CELLS, CONFORMANCE_UNKNOWNS, staleCapabilities, type ConformanceCell } from "../src/conformance/cells.js";
import { applyHonestState } from "../src/honest-state.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** 一格对账。返回问题清单，空 = 过。负例靠它验套件本身。 */
export function checkCell(cell: ConformanceCell, evidenceOverride?: unknown): string[] {
  const problems: string[] = [];
  const path = join(ROOT, cell.evidence);
  if (evidenceOverride === undefined && !existsSync(path)) return [`证据文件不在：${cell.evidence}`];
  const evidence = (evidenceOverride ?? JSON.parse(readFileSync(path, "utf8"))) as {
    steps?: { step: string; status?: string }[];
    key_scan_hits?: unknown[];
  };
  if (Array.isArray(evidence.key_scan_hits) && evidence.key_scan_hits.length > 0) {
    problems.push("证据里有密钥扫描命中，这份证据不该入库");
  }
  for (const name of cell.steps) {
    const step = evidence.steps?.find((s) => s.step === name);
    if (step === undefined) { problems.push(`步骤 ${name} 不在证据里`); continue; }
    const want = cell.expect?.[name] ?? "succeeded";
    if (step.status !== want) problems.push(`步骤 ${name} 状态 ${step.status}，格子声称 ${want}`);
  }
  return problems;
}

describe("A19 证据对账", () => {
  it("每个 verified 格子的证据真在、步骤真成功", () => {
    for (const cell of CONFORMANCE_CELLS) {
      assert.deepEqual(checkCell(cell), [], `${cell.harness}.${cell.capability}`);
    }
  });

  it("矩阵里任何 verified 都必须有格子——没人能手写一个 verified 混过去", () => {
    for (const [harness, entry] of Object.entries(CAPABILITY_MATRIX)) {
      for (const [capability, claim] of Object.entries(entry.claims)) {
        if (claim.level !== "verified") continue;
        assert.ok(
          CONFORMANCE_CELLS.some((c) => c.harness === harness && c.capability === capability),
          `${harness}.${capability} 标了 verified 但套件里没格子`,
        );
      }
    }
  });

  it("负例：取消证据改坏，对账立刻红", () => {
    const cell = CONFORMANCE_CELLS.find((c) => c.harness === "dsh" && c.capability === "cancel")!;
    const evidence = JSON.parse(readFileSync(join(ROOT, cell.evidence), "utf8")) as { steps: { step: string; status: string }[] };
    evidence.steps.find((s) => s.step === "dsh_cancel")!.status = "succeeded";
    assert.ok(checkCell(cell, evidence).length > 0, "套件抓不住改坏的取消证据");
    // 2026-12-21 复跑：cc-haha 去 # 运算符、mcode full 沙箱、claude-code realSpawn+killTreeAndWait 均已真取消并建格。
    assert.ok(CONFORMANCE_CELLS.some((c) => c.harness === "cc-haha" && c.capability === "cancel"));
    assert.equal(CAPABILITY_MATRIX["cc-haha"]!.claims.cancel.level, "verified");
    assert.ok(CONFORMANCE_CELLS.some((c) => c.harness === "mcode" && c.capability === "cancel"));
    assert.equal(CAPABILITY_MATRIX["mcode"]!.claims.cancel.level, "verified");
  });

  it("unknown 格子都有解锁条件，Codex/agy/hermes 按最新实证分级对齐", () => {
    for (const unknown of CONFORMANCE_UNKNOWNS) assert.ok(unknown.unlock.length > 10);
    // 2026-12-22：Codex 按版本分开登记——0.164.0-alpha.9 证 streaming/resume/cancel/usage（tool_bridge 阻塞）；
    // 0.179.0 完整发行包（含 codex-code-mode-host）证 tool_bridge/streaming/usage（resume/cancel 未在 0.179.0 复跑）。
    for (const cap of ["streaming", "resume", "cancel", "usage"] as const) {
      assert.ok(CONFORMANCE_CELLS.some((c) => c.harness === "codex" && c.capability === cap && c.executor_version === "0.164.0-alpha.9"), `codex.${cap}@0.164.0-alpha.9`);
      assert.equal(CAPABILITY_MATRIX["codex"]!.claims[cap].level, "verified", `codex.${cap}`);
    }
    for (const cap of ["tool_bridge", "streaming", "usage"] as const) {
      assert.ok(CONFORMANCE_CELLS.some((c) => c.harness === "codex" && c.capability === cap && c.executor_version === "0.179.0"), `codex.${cap}@0.179.0`);
      assert.equal(CAPABILITY_MATRIX["codex"]!.claims[cap].level, "verified", `codex.${cap}`);
    }
    assert.ok(!CONFORMANCE_CELLS.some((c) => c.harness === "codex" && c.capability === "tool_bridge" && c.executor_version === "0.164.0-alpha.9"));
    assert.ok(!CONFORMANCE_CELLS.some((c) => c.harness === "codex" && c.capability === "resume" && c.executor_version === "0.179.0"));
    assert.ok(!CONFORMANCE_CELLS.some((c) => c.harness === "codex" && c.capability === "cancel" && c.executor_version === "0.179.0"));
    assert.notEqual(CAPABILITY_MATRIX["codex"]!.claims.tool_approval.level, "verified");
    assert.equal(CAPABILITY_MATRIX["antigravity"]!.claims.streaming.level, "verified");
    assert.equal(CAPABILITY_MATRIX["antigravity"]!.claims.resume.level, "verified");
    assert.equal(CAPABILITY_MATRIX["antigravity"]!.claims.cancel.level, "verified");
    assert.equal(CAPABILITY_MATRIX["antigravity"]!.claims.tool_bridge.level, "verified");
    assert.equal(CAPABILITY_MATRIX["hermes"]!.claims.streaming.level, "verified");
    assert.equal(CONFORMANCE_CELLS.find((c) => c.harness === "hermes" && c.capability === "streaming")!.executor_version, "1.0.6");
  });
});

describe("A19 录制回放（A2 原始样本喂真分类器）", () => {
  const probeRoot = join(ROOT, "docs/evidence/a2-probes/2026-12-20");
  const recordings: { dir: string; name: string; data: never }[] = [];
  for (const dir of readdirSync(probeRoot)) {
    for (const file of readdirSync(join(probeRoot, dir))) {
      if (file.endsWith(".json")) recordings.push({ dir, name: file.replace(".json", ""), data: JSON.parse(readFileSync(join(probeRoot, dir, file), "utf8")) as never });
    }
  }
  const replay = (dir: string, name: string) => {
    const found = recordings.find((r) => r.dir === dir && r.name === name);
    assert.ok(found, `录制不在：${dir}/${name}`);
    const d = found.data as { harness: string; exit: { code: number | null; signal: string | null; timed_out: boolean }; stdout: { text: string }; stderr: { text: string } };
    return classifyFailure({ harness: d.harness, exit_code: d.exit.code, signal: d.exit.signal, stdout: d.stdout.text, stderr: d.stderr.text, timed_out: d.exit.timed_out });
  };

  it("122 份录制全量回放不崩，失败形状分类钉死关键格", () => {
    assert.ok(recordings.length >= 110, `录制只剩 ${recordings.length} 份`);
    for (const r of recordings) replay(r.dir, r.name);
    // 被杀 / 超时
    for (const dir of ["claude-code", "cc-haha", "mcode", "antigravity"]) assert.equal(replay(dir, "killed").class, "killed", dir);
    assert.equal(replay("claude-code", "fake-key-mock-401").class, "timeout", "Claude 401 会自己重试到超时，这是实测形状");
    // 会话不存在（DSH 那格是这套回放抓到的真 bug：引号里的 id 把正则隔开了）
    assert.equal(replay("claude-code", "resume-unknown").class, "session_not_found");
    assert.equal(replay("codex", "rpc-thread-resume-unknown").class, "session_not_found");
    assert.equal(replay("dsh-0.2.2-rc.5", "session-id-unknown").class, "session_not_found");
    // 坏旗是我们的 bug，不是用户的
    for (const dir of ["claude-code", "codex", "mcode", "antigravity", "cc-haha"]) assert.equal(replay(dir, "bad-flag").class, "usage_error", dir);
    assert.equal(replay("dsh-0.2.2-rc.5", "permission-mode-bogus").class, "usage_error");
    // 没登录
    for (const [dir, name] of [["claude-code", "no-credentials"], ["mcode", "no-credentials"], ["antigravity", "no-credentials"], ["codex", "exec-no-credentials"], ["dsh-0.2.2-rc.5", "no-credentials"]] as const) {
      assert.equal(replay(dir, name).class, "not_logged_in", `${dir}/${name}`);
    }
    // 安装坏了
    assert.equal(replay("mcode", "ignore-scripts-install").class, "runtime_broken");
    assert.equal(replay("hermes", "installed-home-stream-json-mock-401").class, "auth_rejected");
  });
});

describe("A19 版本失效", () => {
  const descriptor = (version: string | null) => ({
    id: "dsh", label: "DSH", installed: true, version, version_source: "slot",
    availability: "ready", auth_state: "configured",
    capabilities: { streaming: true, resume: true, cancel: true, models: true, slots: true, profiles: true },
  }) as never;

  it("验过的版本保持 verified；升了版本降回未验证并说清；版本未知不乱降", () => {
    assert.equal(applyHonestState(descriptor("0.2.2-rc.5")).capability_claims!.cancel.level, "verified");
    const upgraded = applyHonestState(descriptor("0.3.0-rc.4"));
    assert.equal(upgraded.capability_claims!.cancel.level, "implemented_unverified");
    assert.match(upgraded.capability_claims!.cancel.reason ?? "", /0\.2\.2-rc\.5/);
    assert.equal(applyHonestState(descriptor(null)).capability_claims!.cancel.level, "verified");
    assert.equal(staleCapabilities("hermes", "1.0.6").size, 0, "Hermes 1.0.6 验过版本保持 verified");
    assert.deepEqual([...staleCapabilities("hermes", "9.9.9").keys()].sort(), ["resume", "streaming", "usage"], "Hermes 1.0.6 已记版本，升版本后三格降回未验证");
    assert.equal(staleCapabilities("hermes", null).size, 0, "Hermes 版本未知时不乱降");

    // Codex 多版本分格：0.164.0-alpha.9 与 0.179.0 各自只保留本版实证格，不跨版混用。
    const codexDescriptor = (version: string | null) => ({
      id: "codex", label: "Codex", installed: true, version, version_source: "cli",
      availability: "ready", auth_state: "configured",
      capabilities: { streaming: true, resume: true, cancel: true, models: true, slots: true, profiles: false },
    }) as never;
    assert.deepEqual([...staleCapabilities("codex", "0.164.0-alpha.9").keys()].sort(), ["tool_bridge"]);
    assert.equal(applyHonestState(codexDescriptor("0.164.0-alpha.9")).capability_claims!.tool_bridge.level, "implemented_unverified");
    assert.equal(applyHonestState(codexDescriptor("0.164.0-alpha.9")).capability_claims!.resume.level, "verified");
    assert.deepEqual([...staleCapabilities("codex", "0.179.0").keys()].sort(), ["cancel", "resume"]);
    assert.equal(applyHonestState(codexDescriptor("0.179.0")).capability_claims!.tool_bridge.level, "verified");
    assert.equal(applyHonestState(codexDescriptor("0.179.0")).capability_claims!.streaming.level, "verified");
    assert.equal(applyHonestState(codexDescriptor("0.179.0")).capability_claims!.usage.level, "verified");
    assert.equal(applyHonestState(codexDescriptor("0.179.0")).capability_claims!.resume.level, "implemented_unverified");
    assert.equal(applyHonestState(codexDescriptor("0.179.0")).capability_claims!.cancel.level, "implemented_unverified");
    assert.deepEqual([...staleCapabilities("codex", "9.9.9").keys()].sort(), ["cancel", "resume", "streaming", "tool_bridge", "usage"]);
  });
});
