import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Store } from "../src/db.js";
import { CredentialService } from "../src/credentials/service.js";
import { ProviderService, injectProxyAuth, splitProxyUrl } from "../src/providers/service.js";
import { redactConfigText } from "../src/providers/managed-config.js";
import { AntigravityAdapter, fakeProcess, syncAgyToolBridge } from "../src/adapters/antigravity.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function setup() {
  const dir = makeTempDir("nxc-proxy-auth-");
  const store = new Store(join(dir, "nexuscore.db"));
  const credentials = new CredentialService(store, dir, { backend: "passphrase_vault" });
  credentials.initialize("test-passphrase-not-a-secret-123");
  const providers = new ProviderService(store, dir, credentials);
  return { dir, store, credentials, providers };
}

test("splitProxyUrl and injectProxyAuth handle auth proxies cleanly without leaking userinfo", () => {
  const split = splitProxyUrl("http://alice:p%40ss%3A1@proxy.local:3128/", "代理");
  assert.equal(split.url, "http://proxy.local:3128");
  assert.equal(split.authSecret, "alice:p@ss:1");

  const rebuilt = injectProxyAuth(split.url, split.authSecret);
  assert.equal(rebuilt, "http://alice:p%40ss%3A1@proxy.local:3128");

  const plain = splitProxyUrl("http://proxy.local:3128", "代理");
  assert.equal(plain.url, "http://proxy.local:3128");
  assert.equal(plain.authSecret, null);

  assert.equal(
    redactConfigText("HTTPS_PROXY=http://alice:supersecret@proxy.local:3128").text,
    "HTTPS_PROXY=http://***@proxy.local:3128",
  );
});

test("provider & instance auth proxy stores secret only in vault and injects into child env on demand", () => {
  const { dir, store, credentials, providers } = setup();
  try {
    const sentinelUser = "proxy_user_sentinel";
    const sentinelPass = "proxy_pass_sentinel_9988";
    const rawProxy = `http://${sentinelUser}:${sentinelPass}@egress.internal:3128`;

    // Base URL with userinfo is STILL rejected.
    assert.throws(() =>
      providers.createProvider({
        name: "bad-base",
        protocol: "openai_compat",
        base_url: `https://${sentinelUser}:${sentinelPass}@api.example.com/v1`,
      }),
    );

    // Authenticated proxy on provider goes through formal vault channel.
    const prov = providers.createProvider({
      name: "proxied-provider",
      protocol: "anthropic_compat",
      base_url: "https://api.example.com",
      api_key: "sk-test-dummy-key-123456",
      request_overrides: { proxy: rawProxy },
    });
    assert.equal(prov.request_overrides.proxy, "http://egress.internal:3128");
    assert.ok(prov.request_overrides.proxy_credential_ref?.startsWith("cred_"));
    assert.equal(prov.proxy_credential?.set, true);
    assert.equal(JSON.stringify(prov).includes(sentinelPass), false);
    assert.equal(JSON.stringify(prov).includes(sentinelUser), false);

    // Verify SQLite has zero plaintext proxy credentials.
    const rawRow = store.db.prepare("SELECT request_overrides_json FROM providers WHERE id = ?").get(prov.id) as { request_overrides_json: string };
    assert.equal(rawRow.request_overrides_json.includes(sentinelPass), false);
    assert.equal(rawRow.request_overrides_json.includes(sentinelUser), false);

    // Instance inherits provider proxy + credential and injects only on prepareSessionRun.
    const inst = providers.createInstance({
      name: "proxied-claude",
      harness: "claude-code",
      provider_id: prov.id,
      defaults: { model: "claude-test" },
    });
    const sessionId = "sess_proxy_test";
    const now = new Date().toISOString();
    store.db.prepare(
      `INSERT INTO sessions (id, title, harness, model, status, adapter_protocol_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'idle', 1, ?, ?)`,
    ).run(sessionId, "proxy-test", "claude-code", "claude-test", now, now);
    providers.bindSession(sessionId, inst.id);

    const prepared = providers.prepareSessionRun(sessionId);
    assert.ok(prepared);
    assert.equal(prepared.context.env["HTTPS_PROXY"], rawProxy);
    assert.equal(prepared.context.env["HTTP_PROXY"], rawProxy);
    assert.equal(prepared.context.env["NO_PROXY"], "127.0.0.1,localhost,::1");
    prepared.dispose();

    // Changing instance proxy to a DIFFERENT host must NOT leak provider's proxy credentials.
    const updatedInst = providers.patchInstance(inst.id, {
      request_overrides: { proxy: "http://other-proxy.internal:8080" },
    }).instance;
    assert.equal(updatedInst.request_overrides.proxy, "http://other-proxy.internal:8080");
    assert.equal(updatedInst.request_overrides.proxy_credential_ref, null);
    const preparedOther = providers.prepareSessionRun(sessionId);
    assert.ok(preparedOther);
    assert.equal(preparedOther.context.env["HTTPS_PROXY"], "http://other-proxy.internal:8080");
    assert.equal(preparedOther.context.env["HTTPS_PROXY"]?.includes(sentinelPass), false);
    preparedOther.dispose();

    // Importing full proxy URL from env (e.g. official subscription instance like antigravity).
    const prevProxyEnv = process.env["TEST_AUTH_PROXY_ENV_URL"];
    process.env["TEST_AUTH_PROXY_ENV_URL"] = rawProxy;
    try {
      const agyInst = providers.createInstance({
        name: "agy-proxied",
        harness: "antigravity",
        provider_id: "official:antigravity",
      });
      const imported = providers.importInstanceProxyCredential(agyInst.id, {
        kind: "environment",
        variable: "TEST_AUTH_PROXY_ENV_URL",
      });
      assert.equal(imported.proxy, "http://egress.internal:3128");
      assert.equal(imported.proxy_credential.set, true);
      assert.equal(JSON.stringify(imported).includes(sentinelPass), false);

      // Clone must NOT carry proxy_credential_ref.
      const cloned = providers.cloneInstance(agyInst.id, "agy-cloned");
      assert.equal(cloned.request_overrides.proxy, "http://egress.internal:3128");
      assert.equal(cloned.request_overrides.proxy_credential_ref, null);

      // Deleting provider destroys its proxy credential ref cleanly.
      const agyRef = imported.proxy_credential.ref;
      assert.equal(credentials.status(agyRef)?.set, true);
      providers.deleteInstance(agyInst.id);
      assert.equal(credentials.status(agyRef), null);
    } finally {
      if (prevProxyEnv === undefined) delete process.env["TEST_AUTH_PROXY_ENV_URL"];
      else process.env["TEST_AUTH_PROXY_ENV_URL"] = prevProxyEnv;
    }

    // Cannot pass arbitrary proxy_credential_ref directly.
    assert.throws(() =>
      providers.patchProvider(prov.id, {
        request_overrides: { proxy_credential_ref: "cred_forged" },
      }),
    );

    // Clearing provider proxy removes the credential ref cleanly.
    const provProxyRef = prov.request_overrides.proxy_credential_ref!;
    providers.patchProvider(prov.id, { request_overrides: { proxy: null } });
    assert.equal(credentials.status(provProxyRef), null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agy 1.6.1 recorded fixture parses thinking_tokens, ERROR tool result, denied_actions and avoids cumulative resume usage", async () => {
  const dir = makeTempDir("nxc-agy-fix-");
  try {
    mkdirSync(join(dir, "harness", "antigravity"), { recursive: true });
    const fakeBin = join(dir, "agy");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
    writeFileSync(join(dir, "harness", "antigravity", "config.json"), JSON.stringify({ exe: fakeBin }));

    const fixturePath = resolve(process.cwd(), "..", "..", "docs/evidence/d18-fixtures/antigravity-1.6.1-stream-json.ndjson");
    const lines = readFileSync(fixturePath, "utf8").trim().split("\n");
    // Replay turn 1 (lines 0..14)
    const t1Lines = lines.slice(0, 15);
    const adapter1 = new AntigravityAdapter({
      dataDir: dir,
      exePath: fakeBin,
      spawnImpl: () => fakeProcess({ stdout: t1Lines.map((l) => `${l}\n`), exitCode: 0 }),
    });
    const events1: Array<{ type: string; data: Record<string, unknown> }> = [];
    const run1 = adapter1.run({
      session_id: "s1",
      turn_id: "t1",
      ordinal: 1,
      text: "test",
      harness_session_id: null,
      harness_slot: null,
      harness_profile: null,
      model: null,
      effort: null,
      permission_mode: "plan",
      workspace_path: dir,
      signal: new AbortController().signal,
    });
    for await (const ev of run1.events) {
      events1.push({ type: ev.type, data: ev.data as Record<string, unknown> });
    }

    const errResult = events1.find((e) => e.type === "item.tool_result" && e.data["status"] === "error");
    assert.ok(errResult, "ERROR tool result must be emitted");
    assert.match(String(errResult.data["error"]), /permission check failed/);
    const finalUsage1 = [...events1].reverse().find((e) => e.type === "usage");
    const u1 = finalUsage1?.data["usage"] as Record<string, unknown> | undefined;
    assert.equal(u1?.["reasoning_tokens"], 827);
    assert.equal(u1?.["total_tokens"], 17454);
    const warn1 = events1.find((e) => e.type === "adapter.warning");
    assert.ok(warn1 && String(warn1.data["message"]).includes("拒绝了 1 个动作"));

    // syncAgyToolBridge preserves other servers and restores original file verbatim.
    const agyHome = join(dir, "agy-home");
    mkdirSync(join(agyHome, ".gemini", "config"), { recursive: true });
    const mcpPath = join(agyHome, ".gemini", "config", "mcp_config.json");
    const original = JSON.stringify({ mcpServers: { existing: { command: "echo", args: [] } } }, null, 2) + "\n";
    writeFileSync(mcpPath, original);
    const release = syncAgyToolBridge(agyHome, {
      transport: "mcp_stdio",
      server_name: "nexuscore",
      mcp_config_file: "/tmp/unused",
      bridge_config_file: "/tmp/bridge.json",
      shim_path: "/tmp/shim.js",
      cli_path: "/tmp/cli.js",
      node_path: process.execPath,
      tools: ["nexus_status.session"],
      expires: "turn_end",
    });
    const during = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers: Record<string, unknown> };
    assert.ok(during.mcpServers["existing"]);
    assert.ok(during.mcpServers["nexuscore"]);
    release();
    assert.equal(readFileSync(mcpPath, "utf8"), original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
