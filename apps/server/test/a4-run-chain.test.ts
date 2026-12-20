import assert from "node:assert/strict";
import { spawn as nodeSpawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CcHahaAdapter } from "../src/adapters/cc-haha.js";
import { McodeAdapter } from "../src/adapters/mcode.js";
import { createApp, type AppHandle } from "../src/app.js";

/**
 * A4 链路验收：API 加供应商（假地址假钥匙）→ 保存 → 重启 → 发消息 →
 * 在子进程实际收到的 env/配置文件里查到该供应商，且钥匙在 API 返回、
 * 事件库、整个数据目录里全查不到。
 *
 * 对端等级说清：子进程是真进程，但它是我们写的报告脚本，不是真 cc-haha
 * 或 mcode。所以这证明的是 NexusCore 这一侧的传递链路（配置真生成、
 * 凭据真注入、白名单真生效、重启真还在），不证明真实工具接受这份配置。
 * 真实供应商那步等平台地址到手，用青柠的预算跑，不在这里冒充。
 */

const FAKE_KEY = "sk-fake-a4-chain-0123456789qwer";
const BASE_URL = "https://api.example.invalid/v1";

interface Booted {
  app: AppHandle;
  base: string;
  dir: string;
}

async function api(booted: Booted, method: string, path: string, body?: unknown) {
  const response = await fetch(`${booted.base}${path}`, {
    method,
    headers: {
      authorization: "Bearer test-token",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, json: (await response.json()) as Record<string, any> };
}

function scanTree(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (readFileSync(full).includes(Buffer.from(needle))) hits.push(full);
    }
  };
  walk(dir);
  return hits;
}

/** 报告脚本：把自己收到的 env 和 settings 摘成一条文本事件。钥匙本身不回吐，只回比对结果。 */
function writeCcReporter(dir: string): string {
  const script = join(dir, "cc-reporter.cjs");
  writeFileSync(
    script,
    `const fs = require("fs");
const args = process.argv.slice(2);
const settings = JSON.parse(fs.readFileSync(args[args.indexOf("--settings") + 1], "utf8"));
const report = {
  base_url: process.env.ANTHROPIC_BASE_URL ?? null,
  key_matches: process.env.ANTHROPIC_API_KEY === ${JSON.stringify(FAKE_KEY)},
  config_dir: process.env.CLAUDE_CONFIG_DIR ?? null,
  model_arg: args[args.indexOf("--model") + 1],
  settings_model: settings.model ?? null,
  settings_base: settings.env?.ANTHROPIC_BASE_URL ?? null,
  settings_has_key: JSON.stringify(settings).includes(${JSON.stringify(FAKE_KEY)}),
  grok_off: settings.env?.CC_HAHA_GROK_OAUTH_PROVIDER ?? null,
  leaked: ["NEXUSCORE_AUTH_TOKEN", "OPENAI_API_KEY", "DBUS_SESSION_BUS_ADDRESS"].filter((k) => process.env[k] !== undefined),
  argv_has_key: args.join(" ").includes(${JSON.stringify(FAKE_KEY)}),
};
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-chain-1" }));
console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "REPORT:" + JSON.stringify(report) }] } }));
console.log(JSON.stringify({ type: "result", session_id: "sess-chain-1", result: "done", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }));
`,
  );
  return script;
}

async function bootCc(dir: string, script: string): Promise<Booted> {
  const home = join(dir, "fake-home");
  const ccHome = join(home, ".local", "share", "cc-haha-cli");
  mkdirSync(ccHome, { recursive: true });
  writeFileSync(join(ccHome, "claude-sidecar-x86_64-pc-windows-msvc.exe"), "exe");
  chmodSync(join(ccHome, "claude-sidecar-x86_64-pc-windows-msvc.exe"), 0o755); // A10：Linux 探测认可执行位
  const adapter = new CcHahaAdapter({
    homeDir: home,
    ccHome,
    dataDir: dir,
    // 宿主平台，理由同 cc-haha 测试：注入 linux 在 Windows 上探不到假 .exe。
    isolatedConfigDir: join(dir, "harness", "cc-haha", "home"),
    // 真子进程，只是把 sidecar 换成报告脚本；env/cwd/参数原样透传。
    spawnImpl: (_command, args, options) => nodeSpawn(process.execPath, [script, ...args], options) as never,
  });
  const app = await createApp(
    {
      ...process.env,
      NEXUSCORE_DATA_DIR: dir,
      NEXUSCORE_PORT: "0",
      NEXUSCORE_AUTH_TOKEN: "test-token",
      OPENAI_API_KEY: "sk-other-house-should-not-leak",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/fake-bus",
    },
    [adapter],
    { a4: { credentials: { backend: "passphrase_vault" } } },
  );
  // C10：假 sidecar 冒充 cc-haha，像用户放宽那样切兼容。
  app.memoryTakeover.patchSettings({ default_mode: "compat" });
  const address = app.server.app.server.address() as { port: number };
  return { app, base: `http://127.0.0.1:${address.port}`, dir };
}

async function waitForTurn(booted: Booted, sessionId: string): Promise<any[]> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const { json } = await api(booted, "GET", `/api/v1/events?after_seq=0&limit=1000&session_id=${sessionId}`);
    const events = json["events"] as any[];
    if (events.some((event) => event.type === "turn.completed")) return events;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("轮次没结束");
}

describe("A4 链路：cc-haha 自定义供应商", () => {
  it("加供应商→实例→重启→解锁→发消息，子进程真收到，钥匙全仓查不到", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-a4-chain-"));
    const script = writeCcReporter(dir);
    let booted = await bootCc(dir, script);
    // 断言在哪一步红都要关应用。以前重启前的断言不在 try 里，红一次
    // 就留一个监听着端口的服务端，测试进程永远退不出去——Windows CI
    // 那个 45 分钟就是这么挂的（假 .exe 探不到，会话创建先红）。
    try {
    const seen: string[] = [];
    const record = <T extends { status: number; json: Record<string, any> }>(result: T): T => {
      seen.push(JSON.stringify(result.json));
      return result;
    };

    assert.equal(record(await api(booted, "POST", "/api/v1/credentials/vault/initialize", { passphrase: "passphrase-123" })).status, 200);
    const created = record(await api(booted, "POST", "/api/v1/providers", {
      name: "测试平台", protocol: "anthropic_compat", base_url: BASE_URL, api_key: FAKE_KEY, default_model: "M3.1-flash",
      models: [{ id: "M3.1-flash", label: "M3.1 Flash", source: "user_entered", context_tokens: 512000, max_output_tokens: null, multimodal: null, efforts: ["low", "high"], is_default: true }],
    }));
    assert.equal(created.status, 201);
    const providerId = created.json["provider"].id as string;
    assert.equal(created.json["provider"].credential.last4, FAKE_KEY.slice(-4));

    const instance = record(await api(booted, "POST", "/api/v1/instances", {
      name: "cc 平台", harness: "cc-haha", provider_id: providerId,
    }));
    assert.equal(instance.status, 201);
    const instanceId = instance.json["instance"].id as string;
    const homePath = instance.json["instance"].home_path as string;
    assert.ok(existsSync(join(homePath, "settings.json")));

    const session = record(await api(booted, "POST", `/api/v1/instances/${instanceId}/sessions`, { title: "链路" }));
    assert.equal(session.status, 201);
    const sessionId = session.json["session"].id as string;

    // 重启：配置还在，凭据库锁着，发消息要拿到「去解锁」而不是「没配 Key」。
    await booted.app.close();
    booted = await bootCc(dir, script);
    try {
      assert.equal(record(await api(booted, "GET", "/api/v1/credentials/vault")).json["passphrase_state"], "locked");
      const locked = record(await api(booted, "POST", `/api/v1/sessions/${sessionId}/messages`, { text: "你好" }));
      assert.equal(locked.status, 423);
      assert.match(JSON.stringify(locked.json), /锁着/);

      record(await api(booted, "POST", "/api/v1/credentials/vault/unlock", { passphrase: "passphrase-123" }));
      const sent = record(await api(booted, "POST", `/api/v1/sessions/${sessionId}/messages`, { text: "你好" }));
      assert.equal(sent.status, 202, JSON.stringify(sent.json));
      const events = await waitForTurn(booted, sessionId);
      seen.push(JSON.stringify(events));
      // 直接拿 delta 原文。以前先 JSON.stringify 再正则拆，Windows
      // 路径的反斜杠会被转义两层，比对永远对不上（CI 真挂过）。
      const delta = events
        .map((event) => (event.data as { delta?: string }).delta ?? "")
        .find((line) => line.includes("REPORT:"));
      assert.ok(delta !== undefined, `没拿到子进程报告：${JSON.stringify(events).slice(0, 600)}`);
      const report = JSON.parse(delta.slice(delta.indexOf("REPORT:") + "REPORT:".length)) as Record<string, any>;
      assert.equal(report["base_url"], BASE_URL);
      assert.equal(report["key_matches"], true);
      assert.equal(report["config_dir"], homePath);
      assert.equal(report["model_arg"], "M3.1-flash");
      assert.equal(report["settings_model"], "M3.1-flash");
      assert.equal(report["settings_base"], BASE_URL);
      assert.equal(report["settings_has_key"], false);
      assert.equal(report["argv_has_key"], false);
      assert.deepEqual(report["leaked"], []);

      // 钥匙全仓查不到：API 返回、事件、数据库、配置、临时文件。
      assert.equal(seen.join("").includes(FAKE_KEY), false, "API/事件里有钥匙");
      booted.app.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      assert.deepEqual(scanTree(dir, FAKE_KEY).filter((p) => !p.endsWith("cc-reporter.cjs")), []);
    } finally {
      await booted.app.close();
    }
    } catch (error) {
      await booted.app.close().catch(() => undefined);
      throw error;
    }
  });

  it("漂移后这一轮先不跑，三选一之后能跑", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-a4-drift-"));
    const script = writeCcReporter(dir);
    const booted = await bootCc(dir, script);
    try {
      await api(booted, "POST", "/api/v1/credentials/vault/initialize", { passphrase: "passphrase-123" });
      const provider = (await api(booted, "POST", "/api/v1/providers", {
        name: "p", protocol: "anthropic_compat", base_url: BASE_URL, api_key: FAKE_KEY, default_model: "m1",
      })).json["provider"];
      const instance = (await api(booted, "POST", "/api/v1/instances", {
        name: "cc", harness: "cc-haha", provider_id: provider.id,
      })).json["instance"];
      const session = (await api(booted, "POST", `/api/v1/instances/${instance.id}/sessions`, {})).json["session"];
      const path = join(instance.home_path, "settings.json");
      writeFileSync(path, JSON.stringify({ model: "外部改的" }, null, 2));

      const blocked = await api(booted, "POST", `/api/v1/sessions/${session.id}/messages`, { text: "hi" });
      assert.equal(blocked.status, 409);
      assert.match(JSON.stringify(blocked.json), /三选一/);

      const applied = await api(booted, "POST", `/api/v1/instances/${instance.id}/managed-config/apply`, { drift_resolution: "restore_managed" });
      assert.equal(applied.status, 200);
      const sent = await api(booted, "POST", `/api/v1/sessions/${session.id}/messages`, { text: "hi" });
      assert.equal(sent.status, 202);
      await waitForTurn(booted, session.id);
    } finally {
      await booted.app.close();
    }
  });
});

describe("A4 链路：mcode config.yaml", () => {
  it("轮次期间子进程读到含钥匙的原生配置，轮次结束文件里没钥匙", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-a4-mcode-"));
    const pkgDir = join(dir, "install", "node_modules", "@minimax-ai", "code");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@minimax-ai/code", version: "0.8.9", bin: { mcode: "./cli.js" } }));
    // 真 cli.js 位置上的报告脚本：读 MINIMAX_DATA_DIR/config.yaml，摘成事件。
    writeFileSync(
      join(pkgDir, "cli.js"),
      `const fs = require("fs"); const path = require("path");
let input = ""; process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  const yaml = fs.readFileSync(path.join(process.env.MINIMAX_DATA_DIR, "config.yaml"), "utf8");
  const report = {
    has_base: yaml.includes(${JSON.stringify(BASE_URL)}),
    key_matches: yaml.includes(${JSON.stringify(FAKE_KEY)}),
    model_arg: process.argv[process.argv.indexOf("--model") + 1],
    leaked: ["NEXUSCORE_AUTH_TOKEN", "OPENAI_API_KEY"].filter((k) => process.env[k] !== undefined),
  };
  const line = (o) => console.log(JSON.stringify({ schemaVersion: 1, sessionId: "sess-mcode-1", ...o }));
  line({ type: "session.started" });
  line({ type: "item.started", item: { id: "m1:message", type: "agent_message", contentDelta: "REPORT:" + JSON.stringify(report) } });
  line({ type: "exec.completed", result: { status: "succeeded", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
});
`,
    );
    mkdirSync(join(dir, "harness", "mcode"), { recursive: true });
    writeFileSync(join(dir, "harness", "mcode", "config.json"), JSON.stringify({ root: join(dir, "install") }));
    const adapter = new McodeAdapter({ dataDir: dir, homeDir: join(dir, "fake-home") });
    const app = await createApp(
      { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "test-token", OPENAI_API_KEY: "sk-other" },
      [adapter],
      { a4: { credentials: { backend: "passphrase_vault" } } },
    );
    app.memoryTakeover.patchSettings({ default_mode: "compat" });
    const address = app.server.app.server.address() as { port: number };
    const booted: Booted = { app, base: `http://127.0.0.1:${address.port}`, dir };
    try {
      await api(booted, "POST", "/api/v1/credentials/vault/initialize", { passphrase: "passphrase-123" });
      const provider = (await api(booted, "POST", "/api/v1/providers", {
        name: "MiniMax 平台", protocol: "openai_compat", base_url: BASE_URL, api_key: FAKE_KEY, default_model: "M3.1-flash",
      })).json["provider"];
      const instance = (await api(booted, "POST", "/api/v1/instances", {
        name: "mcode 平台", harness: "mcode", provider_id: provider.id,
      })).json["instance"];
      const session = (await api(booted, "POST", `/api/v1/instances/${instance.id}/sessions`, {})).json["session"];
      const sent = await api(booted, "POST", `/api/v1/sessions/${session.id}/messages`, { text: "hi" });
      assert.equal(sent.status, 202, JSON.stringify(sent.json));
      const events = await waitForTurn(booted, session.id);
      const text = events.map((e) => JSON.stringify(e.data)).find((line) => line.includes("REPORT:"));
      assert.ok(text !== undefined, JSON.stringify(events).slice(0, 800));
      const report = JSON.parse(/REPORT:(\{.*?\})"/.exec(text.replace(/\\"/g, '"'))![1]!) as Record<string, any>;
      assert.equal(report["has_base"], true);
      assert.equal(report["key_matches"], true, "轮次期间原生配置里得有钥匙，不然 mcode 认不了");
      assert.match(String(report["model_arg"]), /\/M3\.1-flash$/);
      assert.deepEqual(report["leaked"], []);
      // 轮次结束：scrub 干净，整个数据目录查不到（cli.js 报告脚本本身除外）。
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(readFileSync(join(instance.home_path, "config.yaml"), "utf8").includes(FAKE_KEY), false);
      assert.equal(JSON.stringify(events).includes(FAKE_KEY), false);
      assert.deepEqual(scanTree(dir, FAKE_KEY).filter((p) => !p.endsWith("cli.js")), []);
    } finally {
      await app.close();
    }
  });
});
