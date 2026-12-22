/**
 * A9 适配器公共运行时：进程、事件、错误、用量、断路器。
 *
 * 负例是重点——这一包修的全是「以前会蒙混过关」的形态：exit 0 空输出
 * 算成功、UTF-8 分片变乱码、长静默判死、未知事件无声丢掉、401 和
 * 网络挤一个码。错误分类直接读 A2 探针样本，不自己编文本；429 是
 * 例外，A2 没录到真 429，测试里如实标 pending。
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ERROR_CODES, type AdapterEvent } from "@nexuscore/contracts";
import { CircuitBreakers } from "../src/adapters/common/breaker.js";
import { classifyFailure, isRetryableCode } from "../src/adapters/common/errors.js";
import { fakeChild } from "../src/adapters/common/fake.js";
import {
  LineDecoder,
  RunDiagnostics,
  finalizeRun,
  killTree,
  killTreeAndWait,
  launchSpecFor,
  realSpawn,
  runLineChild,
  type ChildOutcome,
} from "../src/adapters/common/process.js";
import { preRunSecretScan, secretScanWarning } from "../src/adapters/common/secret-scan.js";
import { CumulativeUsage, mapUsage } from "../src/adapters/common/usage.js";

const probeDir = join(import.meta.dirname, "..", "..", "..", "..", "docs", "evidence", "a2-probes", "2026-12-20");

function probe(harness: string, scenario: string): { exit_code: number | null; stdout: string; stderr: string } {
  const raw = JSON.parse(readFileSync(join(probeDir, harness, `${scenario}.json`), "utf8")) as {
    exit: { code: number | null };
    stdout: { text: string };
    stderr: { text: string };
  };
  return { exit_code: raw.exit.code, stdout: raw.stdout.text, stderr: raw.stderr.text };
}

async function run(
  child: ReturnType<typeof fakeChild>,
  opts: Partial<Parameters<typeof runLineChild>[1]> = {},
  handle: Parameters<typeof runLineChild>[2] = (line) => {
    try {
      const rec = JSON.parse(line) as { text?: string; type?: string };
      if (typeof rec.text === "string") {
        return [{ type: "item.text.delta", data: { item_id: "t", delta: rec.text } } as AdapterEvent];
      }
      return [];
    } catch {
      return [];
    }
  },
): Promise<{ events: AdapterEvent[]; outcome: ChildOutcome; diagnostics: RunDiagnostics }> {
  const diagnostics = (opts.diagnostics as RunDiagnostics) ?? new RunDiagnostics();
  const gen = runLineChild(
    child,
    { harness: "test", platform: "linux", isAborted: () => false, ...opts, diagnostics },
    handle,
  );
  const events: AdapterEvent[] = [];
  let step = await gen.next();
  while (!step.done) {
    events.push(step.value);
    step = await gen.next();
  }
  return { events, outcome: step.value, diagnostics };
}

const spawnFailure = (e: unknown) => {
  throw e;
};

describe("a9 line decoder", () => {
  it("reassembles a multi-byte character split across chunks", () => {
    const decoder = new LineDecoder();
    const bytes = Buffer.from('{"text":"青柠"}\n', "utf8");
    const cut = bytes.indexOf(0xe9) + 1; // 切在「青」三字节中间
    const lines = [...decoder.push(bytes.subarray(0, cut)), ...decoder.push(bytes.subarray(cut))];
    assert.deepEqual(lines, ['{"text":"青柠"}']);
    assert.equal(lines[0]!.includes("�"), false);
  });

  it("handles CRLF, a CR split across chunks, and a trailing half line", () => {
    const decoder = new LineDecoder();
    assert.deepEqual(decoder.push("a\r\nb\r"), ["a"]);
    assert.deepEqual(decoder.push("\nc"), ["b"]);
    assert.deepEqual(decoder.flush(), ["c"]);
  });

  it("keeps invalid utf-8 as replacement characters instead of dropping the line", () => {
    const decoder = new LineDecoder();
    const lines = decoder.push(Buffer.from([0x7b, 0xff, 0x7d, 0x0a]));
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.includes("�"), true);
  });
});

describe("a9 success judgement", () => {
  it("exit 0 with no output at all is a protocol mismatch, not success", async () => {
    const { outcome, diagnostics } = await run(fakeChild({ stdout: [], exitCode: 0 }));
    const failed = finalizeRun({ harness: "test", outcome, diagnostics, sawTerminal: false, spawnFailure });
    assert.equal(failed?.code, ERROR_CODES.HARNESS_PROTOCOL_MISMATCH);
    assert.match(failed!.message, /退出码 0/);
  });

  it("exit 0 with text but no terminal event succeeds and records the degradation", async () => {
    const { outcome, diagnostics } = await run(fakeChild({ stdout: ['{"text":"答完了"}\n'], exitCode: 0 }));
    assert.equal(finalizeRun({ harness: "test", outcome, diagnostics, sawTerminal: false, spawnFailure }), null);
    assert.equal(diagnostics.summary().degraded.length > 0, true);
  });

  it("a signal kill is classified killed, not a generic failure", async () => {
    const { outcome, diagnostics } = await run(fakeChild({ stdout: [], signal: "SIGKILL" }));
    const failed = finalizeRun({ harness: "test", outcome, diagnostics, sawTerminal: false, spawnFailure });
    assert.equal(failed?.code, ERROR_CODES.HARNESS_KILLED);
  });

  it("stdout closing while the process hangs gets tree-killed after the grace", async () => {
    const child = fakeChild({ stdout: ['{"text":"一半"}\n'], stdoutClosesButHangs: true });
    const started = Date.now();
    const { outcome } = await run(child, { stdoutCloseGraceMs: 120 });
    assert.equal(outcome.stdoutClosedEarly, true);
    assert.equal(child.killed, true);
    assert.equal(Date.now() - started < 4000, true);
  });

  it("a long silence only reports still-running and never fails the turn", async () => {
    const child = fakeChild({
      stdout: ['{"text":"想"}\n', '{"text":"完了"}\n'],
      chunkDelayMs: 260,
      exitCode: 0,
    });
    const { events, outcome } = await run(child, { silenceNoticeMs: 100 });
    assert.equal(outcome.timedOut, false);
    assert.equal(events.filter((e) => e.type === "item.text.delta").length, 2);
    assert.equal(
      events.some((e) => e.type === "adapter.warning" && (e.data as { code: string }).code === "HARNESS_STILL_RUNNING"),
      true,
    );
  });

  it("counts a flood of unknown events with bounded samples and escalates the warning", () => {
    const diagnostics = new RunDiagnostics();
    for (let i = 0; i < 500; i += 1) diagnostics.unknown("brand.new", `{"type":"brand.new","i":${i}}`);
    diagnostics.invalid("not json at all");
    const summary = diagnostics.summary();
    assert.equal(summary.unknown_events, 500);
    assert.equal(summary.samples.length <= 5, true);
    const warning = diagnostics.warning("test")!;
    assert.equal((warning.data as { code: string }).code, "PROTOCOL_MAY_HAVE_CHANGED");
  });

  it("redacts secrets out of diagnostic samples", () => {
    const diagnostics = new RunDiagnostics();
    diagnostics.invalid(`oops sk-${"a".repeat(24)}`);
    assert.equal(JSON.stringify(diagnostics.summary()).includes("aaaaaaaa"), false);
  });
});

describe("a9 process launch and kill", () => {
  it("routes .cmd shims through cmd.exe and JS entries through node", () => {
    const shim = launchSpecFor({ exe: "C:\\bin\\claude.cmd", args: ["-p"], platform: "win32", options: {} });
    assert.match(shim.command, /cmd\.exe$/i);
    assert.deepEqual(shim.args.slice(0, 3), ["/d", "/s", "/c"]);
    const js = launchSpecFor({ exe: "/x/cli.js", args: [], platform: "linux", options: {}, nodePath: "/usr/bin/node" });
    assert.equal(js.command, "/usr/bin/node");
    assert.equal(js.options.detached, true);
  });

  it("falls back to child.kill when taskkill is missing, without an uncaught error", async () => {
    const child = fakeChild({ hang: true });
    const emitter = new EventEmitter();
    killTree(child, "win32", {
      taskkillSpawn: () => {
        queueMicrotask(() => emitter.emit("error", Object.assign(new Error("ENOENT"), { code: "ENOENT" })));
        return emitter as never;
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(child.killed, true);
  });

  it("never tree-kills a fake pid on POSIX", () => {
    const child = fakeChild({ hang: true, pid: process.pid });
    killTree(child, "linux");
    assert.equal(child.killed, true); // 只调了假进程自己的 kill()
  });
});

describe("a9 error classification from a2 probes", () => {
  const cases: [string, string, string, string][] = [
    ["claude-code", "claude-code", "no-credentials", "not_logged_in"],
    ["claude-code", "claude-code", "fake-key-mock-401", "auth_rejected"],
    ["claude-code", "claude-code", "resume-unknown", "session_not_found"],
    ["claude-code", "claude-code", "bad-flag", "usage_error"],
    ["cc-haha", "cc-haha", "effort-auto", "usage_error"],
    ["hermes", "hermes", "installed-home-stream-json-mock-401", "auth_rejected"],
    ["mcode", "mcode", "no-credentials", "not_logged_in"],
    ["antigravity", "antigravity", "no-credentials", "not_logged_in"],
  ];
  for (const [harness, dir, scenario, expected] of cases) {
    it(`${harness} ${scenario} -> ${expected}`, () => {
      const sample = probe(dir, scenario);
      const verdict = classifyFailure({ harness, ...sample });
      assert.equal(verdict.class, expected, `${scenario}: ${sample.stderr.slice(0, 200)} ${sample.stdout.slice(0, 200)}`);
    });
  }

  it("dsh structured MISSING_CREDENTIAL beats any text", () => {
    const verdict = classifyFailure({
      harness: "dsh",
      exit_code: 1,
      stdout: "",
      stderr: "",
      structured_code: "MISSING_CREDENTIAL",
    });
    assert.equal(verdict.class, "not_logged_in");
    assert.equal(verdict.basis, "structured_event");
  });

  it("429 stays pending_real_call because a2 never recorded one", () => {
    // 形态按 HTTP 状态构造，不是探针。证据等级不许冒充。
    const verdict = classifyFailure({
      harness: "claude-code",
      exit_code: 1,
      stdout: "",
      stderr: "HTTP 429 Too Many Requests, retry-after: 30",
    });
    assert.equal(verdict.class, "rate_limited");
    assert.equal(verdict.evidence, "pending_real_call");
    assert.equal(verdict.disposition, "wait_reset");
    assert.equal(verdict.retry_after_ms, 30_000);
  });

  it("retry whitelist excludes auth, quota, bad workspace and our own bugs", () => {
    for (const code of [
      ERROR_CODES.HARNESS_NOT_LOGGED_IN,
      ERROR_CODES.HARNESS_AUTH_REJECTED,
      ERROR_CODES.HARNESS_QUOTA_EXHAUSTED,
      ERROR_CODES.HARNESS_RATE_LIMITED,
      ERROR_CODES.HARNESS_BAD_WORKSPACE,
      ERROR_CODES.HARNESS_USAGE_ERROR,
      ERROR_CODES.HARNESS_CIRCUIT_OPEN,
    ]) {
      assert.equal(isRetryableCode(code), false, code);
    }
    assert.equal(isRetryableCode(ERROR_CODES.HARNESS_NETWORK), true);
    assert.equal(isRetryableCode(ERROR_CODES.HARNESS_TIMEOUT), true);
  });
});

describe("a9 usage", () => {
  it("unknown fields stay null and an empty object emits nothing", () => {
    const usage = mapUsage({ input_tokens: 5 }, { input: ["input_tokens"], output: ["output_tokens"] }, { final: true });
    assert.equal(usage?.output_tokens, null);
    assert.equal(mapUsage({}, { input: ["input_tokens"], output: ["output_tokens"] }, { final: true }), null);
  });

  it("codex thread totals become this turn's delta and never shrink", () => {
    const frame = (input: number, output: number) =>
      mapUsage(
        { inputTokens: input, outputTokens: output, totalTokens: input + output },
        { input: ["inputTokens"], output: ["outputTokens"], total: ["totalTokens"] },
        { final: false },
      )!;
    const cumulative = new CumulativeUsage("turn-1");
    // 线程里已经有 1000；本轮三步，工具越多的轮次旧代码少记得越厉害。
    cumulative.push(frame(1100, 50), frame(100, 50));
    cumulative.push(frame(1300, 120), frame(200, 70));
    const replay = cumulative.push(frame(1200, 90), frame(0, 0));
    assert.equal(replay?.input_tokens, 300);
    assert.equal(cumulative.final()?.input_tokens, 300);
    assert.equal(cumulative.final()?.output_tokens, 120);
  });
});

describe("a9 circuit breaker and failover gate", () => {
  function store(): { getKv(k: string): string | undefined; setKv(k: string, v: string): void } {
    const map = new Map<string, string>();
    return { getKv: (k) => map.get(k), setKv: (k, v) => void map.set(k, v) };
  }

  it("one auth failure opens it, cooldown expiry probes, success closes", () => {
    let now = 1_000_000;
    const breakers = new CircuitBreakers(store(), () => now);
    const key = { harness: "claude-code", instance_id: "i1", provider_id: "p1" };
    breakers.record(key, { ok: false, error_class: "auth_rejected", message: "HTTP 401" });
    assert.equal(breakers.check(key)?.state, "open");
    now += 24 * 60 * 60_000;
    assert.equal(breakers.check(key), null); // half_open，放试探轮
    assert.equal(breakers.list()[0]?.state, "half_open");
    breakers.record(key, { ok: true });
    assert.equal(breakers.list().length, 0);
  });

  it("a failed probe reopens, and rate limits need three strikes", () => {
    let now = 0;
    const breakers = new CircuitBreakers(store(), () => now);
    const key = { harness: "codex", instance_id: "i2", provider_id: null };
    for (let i = 0; i < 2; i += 1) breakers.record(key, { ok: false, error_class: "rate_limited", message: "429" });
    assert.equal(breakers.check(key), null);
    breakers.record(key, { ok: false, error_class: "rate_limited", message: "429" });
    assert.equal(breakers.check(key)?.state, "open");
    now += 24 * 60 * 60_000;
    breakers.record(key, { ok: false, error_class: "rate_limited", message: "429 again" });
    assert.equal(breakers.check(key)?.state, "open");
  });

  it("instances do not share a breaker, and state survives a restart", () => {
    const backing = store();
    const first = new CircuitBreakers(backing, () => 0);
    first.record({ harness: "dsh", instance_id: "a", provider_id: null }, { ok: false, error_class: "not_logged_in" });
    const reopened = new CircuitBreakers(backing, () => 0);
    assert.equal(reopened.check({ harness: "dsh", instance_id: "a", provider_id: null })?.state, "open");
    assert.equal(reopened.check({ harness: "dsh", instance_id: "b", provider_id: null }), null);
  });

  it("without an approved chain the gate waits instead of switching paid sources", () => {
    const breakers = new CircuitBreakers(store(), () => 0);
    const source = { harness: "claude-code", instance_id: "a", provider_id: null };
    const candidate = { harness: "claude-code", instance_id: "b", provider_id: null };
    assert.equal(breakers.failoverTarget(source, [candidate]).action, "wait");
    breakers.setChain("a", ["b"]);
    assert.equal(breakers.failoverTarget(source, [candidate]).action, "transfer");
    breakers.record(candidate, { ok: false, error_class: "auth_rejected" });
    assert.equal(breakers.failoverTarget(source, [candidate]).action, "wait");
  });
});

describe("a9 secret scan call site", () => {
  it("reports kinds and exposed file names, never values", () => {
    const dir = mkdtempSync(join(tmpdir(), "a9-scan-"));
    writeFileSync(join(dir, ".env"), "SECRET=1\n");
    const secret = `sk-${"b".repeat(24)}`;
    const result = preRunSecretScan(`用这个 ${secret} 调一下`, dir);
    assert.deepEqual(result.prompt_kinds, ["sk-key"]);
    assert.deepEqual(result.workspace_files, [".env"]);
    assert.equal((secretScanWarning(result) ?? "").includes("bbbb"), false);
    assert.equal(secretScanWarning(preRunSecretScan("普通问题", null)), null);
  });
});

describe("killTreeAndWait & v2 unknownEvents", () => {
  it("unknownEvents 按原生事件名去重并脱敏摘录", () => {
    const diag = new RunDiagnostics();
    diag.unknown("system/thinking_tokens", '{"type":"system","subtype":"thinking_tokens","secret":"sk-abcdefghijklmnopqrstuvwx"}');
    diag.unknown("system/thinking_tokens", '{"type":"system","subtype":"thinking_tokens","dup":true}');
    const events = diag.unknownEventItems();
    assert.equal(events.length, 1);
    assert.equal(events[0]!.type, "adapter.unknown_event");
    assert.equal(events[0]!.data.native_type, "system/thinking_tokens");
    assert.ok(!events[0]!.data.excerpt.includes("sk-abcdefghijklmnopqrstuvwx"));
  });

  if (process.platform === "linux") {
    it("Linux 下取消能清理子进程组与 setsid 脱离后的后代进程（有界等待+二次回收）", async () => {
      const marker = `60.${Math.floor(10000 + Math.random() * 89999)}`;
      const child = realSpawn("bash", ["-c", `setsid sleep ${marker} </dev/null >/dev/null 2>&1 & wait`], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let exited = false;
      child.once("exit", () => { exited = true; });
      await new Promise((r) => setTimeout(r, 250));
      const { spawnSync } = await import("node:child_process");
      assert.equal(spawnSync("pgrep", ["-f", `sleep ${marker}`]).status, 0, "sleep 应在取消前存活");
      const res = await killTreeAndWait(child, "linux", { isExited: () => exited, maxWaitMs: 1_500, reapDelayMs: 150 });
      assert.equal(res.aliveAfter, false);
      assert.equal(spawnSync("pgrep", ["-f", `sleep ${marker}`]).status, 1, "sleep 应在取消返回后已退出");
    });
  }
});
