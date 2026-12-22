/**
 * DeepSeek-Flash 全面代码审查（84 批）关键回归测试。
 * 覆盖高/中严重度真 bug 修复，确保后续改动不会回退。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { nodeEnginesVerdict, resolveMemoryViewEditBodySchema, freshEyesRunBodySchema } from "@nexuscore/contracts";
import { SecretScanner, residualSecretPatterns } from "../src/backup/secret-content.js";
import { redactDeep } from "../src/tool-bridge/redact.js";
import { evaluateChildPermission } from "../src/security/parent-permission.js";
import { staleCapabilities } from "../src/conformance/cells.js";
import { scanYamlKeys, spliceYamlBlock, setYamlTopScalar } from "../src/providers/yaml-lite.js";
import { overlayHermesMemoryConfig, readHermesMemorySwitches, ensureHermesMemoryOff } from "../src/adapters/hermes-memory.js";
import { CumulativeUsage } from "../src/adapters/common/usage.js";
import { UsageAccumulator } from "../src/budget/usage.js";
import { seedForHarness } from "../src/profiles/seed.js";
import { resolveConfig } from "../src/config.js";
import { normalizeScopeEntry } from "../src/isolation/scope.js";
import { assembleChildEnv, proxyEnv } from "../src/adapters/child-env.js";
import { unifiedDiff } from "../src/providers/managed-config.js";
import { acquireInstanceLock } from "../src/instance-lock.js";
import { actionHashOf } from "../src/approvals/service.js";
import { render } from "../src/cli/render.js";
import { handleMcpMessage } from "../src/tool-bridge/mcp.js";
import { readCleanupQueue as realReadCleanupQueue } from "../src/adapters/temp-files.js";
import { detectDshCapabilities, EMPTY_CAPABILITIES } from "../src/adapters/dsh-capabilities.js";
import { evaluatePolicy } from "../src/missions/policy.js";
import { quarantineDelivery, listQuarantined } from "../src/teams/mailbox.js";
import { parseCcHahaProviders } from "../src/providers/cc-haha-import.js";
import { fakeChild } from "../src/adapters/common/fake.js";
import { Store } from "../src/db.js";
import { searchSessions, indexTurn } from "../src/work/search.js";

function withTmp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "nxc-revfix-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("review-fixes regression tests (B1-B84)", () => {
  it("B70 #1/#4: SecretScanner redacts full Authorization Bearer token and returns original Buffer when unchanged", () => {
    const scanner = new SecretScanner(false);
    const token = "eyJhbGciOiJIUzI1NiJ9.abcdefghijklmno.123456";
    const text = `Authorization: Bearer ${token}\nplain=hello\n`;
    const scanned = scanner.scanText("req.txt", text);
    assert.ok(!scanned.includes(token), "bearer token must not remain");
    assert.deepEqual(residualSecretPatterns(Buffer.from(scanned, "utf8")), []);

    const clean = Buffer.from('{"ok": true, "name": "demo"}', "utf8");
    const cleanOut = new SecretScanner(false).scanFile("ok.json", clean, "json");
    assert.strictEqual(cleanOut, clean, "unchanged json should return original buffer");
    const cleanTxt = Buffer.from("just plain text\n", "utf8");
    assert.strictEqual(new SecretScanner(false).scanFile("ok.txt", cleanTxt, "text"), cleanTxt);
  });

  it("B80 #1/#2: redactDeep redacts sensitive keys and caps depth > 8 without leaking", () => {
    const out = redactDeep({
      password: "pw",
      authorization: "Basic dXNlcjpwYXNz",
      api_key: "abc",
      status: "present",
      credentials_configured: "yes",
    }) as Record<string, unknown>;
    assert.equal(out["password"], "<redacted>");
    assert.equal(out["authorization"], "<redacted>");
    assert.equal(out["api_key"], "<redacted>");
    assert.equal(out["status"], "present");
    assert.equal(out["credentials_configured"], "yes");

    let nested: unknown = { secret: "sk-1234567890abcdef" };
    for (let i = 0; i < 12; i += 1) nested = { child: nested };
    const serialized = JSON.stringify(redactDeep(nested));
    assert.ok(!serialized.includes("sk-1234567890abcdef"));
    assert.ok(serialized.includes("<redacted:max-depth>"));
  });

  it("B80 #3: evaluateChildPermission denies parent directory containing forbidden root", () => {
    withTmp((dir) => {
      const dataDir = join(dir, "nxc-data");
      mkdirSync(dataDir, { recursive: true });
      const verdict = evaluateChildPermission({
        parentMode: "workspace",
        childMode: "workspace",
        childWorkspace: dir,
        allowedRoots: [dir],
        forbiddenRoots: [dataDir],
      });
      assert.equal(verdict.action, "deny");
    });
  });

  it("B62 #3: staleCapabilities uses token boundaries instead of substring match", () => {
    const stalePrefix = staleCapabilities("hermes", "1.0.60");
    assert.ok(stalePrefix.has("streaming"), "1.0.6 must not match 1.0.60");
    const keepPlus = staleCapabilities("hermes", "1.0.6+build1");
    assert.equal(keepPlus.size, 0, "1.0.6 must match 1.0.6+build1");
    const keepV = staleCapabilities("hermes", "v1.0.6");
    assert.equal(keepV.size, 0, "1.0.6 must match v1.0.6");
  });

  it("B72 #2-#5: yaml-lite handles quoted empty + comment, block scalars, CRLF, and key quoting", () => {
    const keys = scanYamlKeys('custom_provider:\n  x:\n    options:\n      apiKey: "" # empty\n');
    const apiKey = keys.find((k) => k.path.join(".") === "custom_provider.x.options.apiKey");
    assert.equal(apiKey?.has_value, false);

    const blockKeys = scanYamlKeys("note: |\n  fakeKey: should_not_match\nreal: ok\n");
    assert.equal(blockKeys.some((k) => k.path.includes("fakeKey")), false);
    assert.equal(blockKeys.some((k) => k.path.join(".") === "real"), true);

    const crlf = "a: 1\r\nb: 2\r\n";
    const updated = setYamlTopScalar(crlf, "b", "3");
    assert.ok(updated.includes("\r\n"), "CRLF should be preserved");
    assert.equal(updated, "a: 1\r\nb: 3\r\n");

    const spliced = spliceYamlBlock("root:\n", ["root", "a:b"], ["  \"a:b\": 1"]);
    assert.ok(spliced.includes('"a:b": 1'));
  });

  it("B77 #3-#6: hermes-memory handles col-0 comments, # inside values, empty values, and skips backup when unchanged", () => {
    const text = "memory:\n# comment inside memory\n  memory_enabled: true\n  user_profile_enabled: true\n  nudge_interval: 5\nother: foo#bar\n";
    const out = overlayHermesMemoryConfig(text);
    assert.ok(out.includes("memory_enabled: false"));
    assert.ok(out.includes("user_profile_enabled: false"));
    assert.ok(out.includes("nudge_interval: 0"));
    assert.ok(out.includes("other: foo#bar"));

    withTmp((dir) => {
      const home = join(dir, "home");
      const data = join(dir, "data");
      mkdirSync(home, { recursive: true });
      mkdirSync(data, { recursive: true });
      writeFileSync(join(home, "config.yaml"), "memory:\n  memory_enabled: false\n  user_profile_enabled: false\n  nudge_interval: 0\n");
      const overlay = ensureHermesMemoryOff(data, home);
      assert.equal(overlay.changed, false);
      assert.equal(overlay.restoreAction.kind, "ephemeral");

      writeFileSync(join(home, "config.yaml"), "memory:\n  memory_enabled:\n  user_profile_enabled: true # note\n");
      const sw = readHermesMemorySwitches(home);
      assert.equal(sw["memory_enabled"], null);
      assert.equal(sw["user_profile_enabled"], "true");
    });
  });

  it("B81 #1: CumulativeUsage diff preserves null instead of treating missing baseline as 0", () => {
    const acc = new CumulativeUsage("t1");
    acc.push(
      { input_tokens: 100, output_tokens: 20, cache_read_tokens: 500, cache_write_tokens: null, reasoning_tokens: null, total_tokens: 120, source: "provider", final: false },
      { input_tokens: 40, output_tokens: 10, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null, total_tokens: 50, source: "provider", final: false },
    );
    const fin = acc.final();
    assert.equal(fin?.input_tokens, 40);
    assert.equal(fin?.cache_read_tokens, null);
  });

  it("B71 #2: UsageAccumulator cumulative_snapshots keeps maxComponents on replayed smaller final", () => {
    const acc = new UsageAccumulator("antigravity");
    acc.push({ input_tokens: 200, output_tokens: 100, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null, total_tokens: 300, source: "provider", final: false });
    acc.push({ input_tokens: 50, output_tokens: 20, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null, total_tokens: 70, source: "provider", final: true });
    const merged = acc.merged();
    assert.equal(merged.components.input_tokens, 200);
    assert.equal(merged.total_tokens, 300);
    assert.equal(merged.final, true);
  });

  it("B76 #1 / B79 #6 / B83 #10: contracts engines ^0/^0.0, transparency import revision, fresh-eyes selector", () => {
    assert.equal(nodeEnginesVerdict("0.5.0", "^0").ok, true);
    assert.equal(nodeEnginesVerdict("1.0.0", "^0").ok, false);
    assert.equal(nodeEnginesVerdict("0.0.5", "^0.0").ok, true);
    assert.equal(nodeEnginesVerdict("0.1.0", "^0.0").ok, false);
    assert.equal(nodeEnginesVerdict("0.0.3", "^0.0.3").ok, true);
    assert.equal(nodeEnginesVerdict("0.0.4", "^0.0.3").ok, false);

    assert.equal(resolveMemoryViewEditBodySchema.safeParse({ action: "import" }).success, false);
    assert.equal(resolveMemoryViewEditBodySchema.safeParse({ action: "import", expected_revision: 2 }).success, true);
    assert.equal(resolveMemoryViewEditBodySchema.safeParse({ action: "discard" }).success, true);

    assert.equal(freshEyesRunBodySchema.safeParse({}).success, false);
    assert.equal(freshEyesRunBodySchema.safeParse({ harness_id: "codex" }).success, true);
    assert.equal(freshEyesRunBodySchema.safeParse({ instance_id: "inst-1" }).success, true);
  });

  it("B83 #3/#6/#8, B80 #6/#7/#9/#10, B78 #2/#4/#7/#8, B70 #6, B73 #11, B75 #4/#5, B46 #6", async () => {
    assert.equal(seedForHarness("toString").source, "default");
    assert.throws(() => resolveConfig({ NEXUSCORE_PORT: "   " }), /NEXUSCORE_PORT/);
    assert.equal(normalizeScopeEntry("src/./a//b/"), "src/a/b");

    const env = assembleChildEnv({ base: { PATH: "/bin" }, injected: proxyEnv("http://127.0.0.1:8080") });
    assert.equal(env["HTTP_PROXY"], "http://127.0.0.1:8080");
    assert.equal(env["http_proxy"], "http://127.0.0.1:8080");

    const diff = unifiedDiff("token: sk-aaaaaaaaaaaa\n", "token: sk-bbbbbbbbbbbb\n", "cfg");
    assert.ok(diff.includes("仅敏感值变更"), "secret-only change must not produce empty diff");

    const rendered = render({ api_key: "line1\nline2" }, "zh-CN");
    assert.ok(!rendered.includes("line1") && rendered.includes("••••"));

    assert.ok(Object.isFrozen(EMPTY_CAPABILITIES));
    assert.ok(Object.isFrozen(EMPTY_CAPABILITIES.flags));
    const cap = detectDshCapabilities("/nonexistent-path-xyz");
    assert.equal(cap.detected, false);
    assert.notStrictEqual(cap.flags, EMPTY_CAPABILITIES.flags);

    withTmp((dir) => {
      mkdirSync(join(dir, "tmp"), { recursive: true });
      writeFileSync(join(dir, "tmp", ".cleanup-queue.json"), JSON.stringify([null, { path: "/tmp/a" }, { nope: 1 }]));
      const q = realReadCleanupQueue(dir);
      assert.equal(q.length, 1);
      assert.equal(q[0]?.attempts, 0);

      assert.equal(quarantineDelivery(dir, "../bad", "m", "f"), false);
      assert.deepEqual(listQuarantined(dir, "../bad", "m"), []);

      const lock = acquireInstanceLock(dir);
      assert.ok(readFileSync(lock.file, "utf8").includes(String(process.pid)));
      lock.release();
    });

    const mcpRes = await handleMcpMessage(
      { listTools: () => [], callTool: async () => undefined },
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x" } },
    ) as { result: { content: Array<{ text: string }> } };
    assert.equal(mcpRes.result.content[0]?.text, "null");

    const cc = parseCcHahaProviders("/nonexistent/providers.json");
    assert.equal(cc.preview.found, false);
    withTmp((dir) => {
      const fp = join(dir, "providers.json");
      writeFileSync(fp, JSON.stringify([{ id: "bad", name: "bad", protocol: "openai", baseUrl: "file:///etc/passwd" }]));
      const parsed = parseCcHahaProviders(fp);
      assert.equal(parsed.preview.candidates[0]?.importable, false);
    });

    const vNull = evaluatePolicy("m1", { decision_authority: "collaborative_delegation", behavior_tendency: "faithful_executor", resource_strategy: "lean", overrides: {} }, { mission_id: "m1", action: "workspace_write", context: { target_mission_id: null as unknown as string } });
    assert.notEqual(vNull.hard_rule, "cross_mission_access");
    const vBadOv = evaluatePolicy("m1", { decision_authority: "autonomous_operation", behavior_tendency: "faithful_executor", resource_strategy: "lean", overrides: { workspace_write: "yolo" as never } }, { mission_id: "m1", action: "workspace_write" });
    assert.equal(vBadOv.decision, "deny");

    assert.notEqual(
      actionHashOf({ action_kind: "file_write", tool_name: "write", target: "/a", params: {} }),
      actionHashOf({ action_kind: "file_write", tool_name: "write", target: "/b", params: {} }),
    );

    const proc = fakeChild({ hang: true });
    let stderrEnded = false;
    proc.stderr.on("end", () => { stderrEnded = true; });
    proc.stderr.resume();
    proc.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stderrEnded, true);
  });

  it("B81 #6: searchSessions escapes LIKE wildcards", () => {
    withTmp((dir) => {
      const store = new Store(join(dir, "test.db"));
      try {
        store.insertSession({
          id: "s1", harness: "mock", title: "normal abc", status: "idle",
          harness_locked: 0, harness_session_id: null, model: null, effort: null,
          permission_mode: null, workspace_path: null, harness_slot: null, harness_profile: null,
          adapter_protocol_version: 1,
          kind: "user_chat", mission_id: null, archived_at: null, project_id: null,
          pending_handoff: null, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
        });
        store.insertTurn({
          id: "t1", session_id: "s1", ordinal: 1, user_item_id: "u1", user_text: "100% literal",
          status: "succeeded", harness_session_id: null,
          error_json: null, usage_json: null, adapter_protocol_version: 1,
          started_at: "2026-01-01T00:00:00.000Z", ended_at: "2026-01-01T00:00:01.000Z",
        });
        store.insertSession({
          id: "s2", harness: "mock", title: "other", status: "idle",
          harness_locked: 0, harness_session_id: null, model: null, effort: null,
          permission_mode: null, workspace_path: null, harness_slot: null, harness_profile: null,
          adapter_protocol_version: 1,
          kind: "user_chat", mission_id: null, archived_at: null, project_id: null,
          pending_handoff: null, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
        });
        store.insertTurn({
          id: "t2", session_id: "s2", ordinal: 1, user_item_id: "u2", user_text: "1000 literal",
          status: "succeeded", harness_session_id: null,
          error_json: null, usage_json: null, adapter_protocol_version: 1,
          started_at: "2026-01-01T00:00:00.000Z", ended_at: "2026-01-01T00:00:01.000Z",
        });
        indexTurn(store, "s1", "t1");
        indexTurn(store, "s2", "t2");
        const res = searchSessions(store, "100%", 10) as { hits: Array<{ session_id: string }> };
        assert.deepEqual(res.hits.map((h) => h.session_id), ["s1"]);
      } finally {
        store.close();
      }
    });
  });
});
