import assert from "node:assert/strict";
import { spawn as nodeSpawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CcHahaAdapter } from "../src/adapters/cc-haha.js";
import { DshAdapter } from "../src/adapters/dsh.js";
import { createApp, type AppHandle } from "../src/app.js";

/**
 * A5 验收（服务端这一半）。
 *
 * 对端等级说清：子进程是真进程，但二进制是我们写的报告脚本，不是真
 * cc-haha；上游 /models 是本机真 HTTP 服务，不是 MiniMax。所以这证明
 * NexusCore 这一侧的完整链路（界面会发的那些请求 → 持久化 → 重启 →
 * 适配器参数 → 子进程真收到、账本真记），不证明真实工具接受配置。
 * 真实工具那步在 docs/evidence/a5-settings/ 的走查里，跑到哪算哪。
 */

const FAKE_KEY = "sk-a5-fake-key-do-not-leak-9876";

interface Booted { app: AppHandle; base: string; dir: string }

async function api(booted: Booted, method: string, path: string, body?: unknown) {
  const response = await fetch(`${booted.base}${path}`, {
    method,
    headers: {
      authorization: "Bearer a5-test-token",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, json: (await response.json()) as Record<string, any> };
}

function writeReporter(dir: string): string {
  const script = join(dir, "reporter.cjs");
  writeFileSync(script, `const fs = require("fs");
const args = process.argv.slice(2);
const report = {
  base_url: process.env.ANTHROPIC_BASE_URL ?? null,
  key_matches: process.env.ANTHROPIC_API_KEY === ${JSON.stringify(FAKE_KEY)},
  config_dir: process.env.CLAUDE_CONFIG_DIR ?? null,
  model_arg: args.includes("--model") ? args[args.indexOf("--model") + 1] : null,
  effort_arg: args.includes("--effort") ? args[args.indexOf("--effort") + 1] : null,
};
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "a5-sess" }));
console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "REPORT:" + JSON.stringify(report) }] } }));
console.log(JSON.stringify({ type: "result", session_id: "a5-sess", result: "done", is_error: false, usage: { input_tokens: 11, output_tokens: 7 } }));
`);
  return script;
}

function plantDshSlot(parent: string, version: string, permission: boolean): string {
  const root = join(parent, `slot-${version}`);
  const pkg = join(root, "node_modules", "@deepseek-ai", "dsh");
  mkdirSync(join(pkg, "lib"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version, bin: { dsh: "lib/bin.js" } }));
  writeFileSync(join(pkg, "lib", "bin.js"), "// launcher\n");
  const headless = join(root, "node_modules", "@deepseek-ai", "dsh-headless");
  mkdirSync(join(headless, "lib"), { recursive: true });
  writeFileSync(join(headless, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-headless", version }));
  writeFileSync(join(headless, "lib", "index.js"), "export {}\n");
  const options = ['.option("--profile <name>"', '.option("--json"', '.option("--session-id <id>"'];
  if (permission) options.push('.option("--permission-mode <preset>"', '.option("--approval-policy <p>"');
  writeFileSync(join(headless, "lib", "startup.js"), options.join("\n"));
  writeFileSync(join(headless, "lib", "json-stream-x.js"), 'type: "final"\ninputTokens outputTokens\n');
  return root;
}

async function boot(dir: string, script: string): Promise<Booted> {
  const home = join(dir, "fake-home");
  const ccHome = join(home, ".local", "share", "cc-haha-cli");
  mkdirSync(ccHome, { recursive: true });
  writeFileSync(join(ccHome, "claude-sidecar-x86_64-pc-windows-msvc.exe"), "exe");
  chmodSync(join(ccHome, "claude-sidecar-x86_64-pc-windows-msvc.exe"), 0o755); // A10：Linux 探测认可执行位
  // K1 没权限旗、K2 有——BUG-A5-2 的原样场景。
  const k1 = plantDshSlot(dir, "0.1.7-rc.2", false);
  const k2 = plantDshSlot(dir, "0.3.0-rc.3", true);
  const slotsDir = join(dir, "harness", "dsh");
  mkdirSync(slotsDir, { recursive: true });
  writeFileSync(join(slotsDir, "slots.json"), JSON.stringify({
    slots: [
      { id: "k1", root: k1, dsh_home: join(dir, "dsh-home-k1") },
      { id: "k2", root: k2, dsh_home: join(dir, "dsh-home-k2") },
    ],
  }));
  const cc = new CcHahaAdapter({
    homeDir: home, ccHome, dataDir: dir, // 宿主平台：注入 linux 时 Windows 上假 .exe 没可执行位，探测不到
    isolatedConfigDir: join(dir, "harness", "cc-haha", "home"),
    spawnImpl: (_command, args, options) => nodeSpawn(process.execPath, [script, ...args], options) as never,
  });
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "a5-test-token" },
    [cc, new DshAdapter({ dataDir: dir })],
    { a4: { credentials: { backend: "passphrase_vault" } } },
  );
  // C10：严格是产品默认，假进程没跑过 canary 会被启动闸拦。这里像用户
  // 逐家放宽那样显式切兼容——闸本身在 c10 测试真测，接管状态在下面断言。
  app.memoryTakeover.patchSettings({ default_mode: "compat" });
  const address = app.server.app.server.address() as { port: number };
  return { app, base: `http://127.0.0.1:${address.port}`, dir };
}

async function setupInstance(booted: Booted, baseUrl: string): Promise<{ providerId: string; instanceId: string }> {
  await api(booted, "POST", "/api/v1/credentials/vault/initialize", { passphrase: "passphrase-123" });
  const provider = await api(booted, "POST", "/api/v1/providers", {
    name: "A5 平台", protocol: "anthropic_compat", base_url: baseUrl, api_key: FAKE_KEY,
    models: [{ id: "hand-only", label: "手填的", source: "user_entered", context_tokens: 512000, max_output_tokens: 128000, multimodal: true, efforts: [] }],
  });
  assert.equal(provider.status, 201, JSON.stringify(provider.json));
  const providerId = provider.json["provider"].id as string;
  const instance = await api(booted, "POST", "/api/v1/instances", { name: "cc A5", harness: "cc-haha", provider_id: providerId });
  assert.equal(instance.status, 201, JSON.stringify(instance.json));
  return { providerId, instanceId: instance.json["instance"].id as string };
}

describe("A5 槽位能力与会话校验（BUG-A5-2 / CFG-08 / CFG-24）", () => {
  it("K1 没权限、K2 有，描述符不再任一支持就全广告，选错当场被拦", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-a5-slots-"));
    const booted = await boot(dir, writeReporter(dir));
    try {
      const harnesses = await api(booted, "GET", "/api/v1/harnesses");
      const dsh = (harnesses.json["harnesses"] as any[]).find((h) => h.id === "dsh");
      assert.deepEqual(dsh.capabilities.permission_modes, [], "交集为空，不许广告全部");
      assert.equal(dsh.capabilities.models, false);

      const all = await api(booted, "GET", "/api/v1/harnesses/dsh/capabilities");
      assert.equal(all.json["slots"].length, 2);
      assert.deepEqual(all.json["slots"].find((s: any) => s.id === "k1").permission_modes, []);
      assert.deepEqual(all.json["slots"].find((s: any) => s.id === "k2").permission_modes,
        ["read-only", "workspace-write", "danger-full-access"], "plan-mode 是编的，不许出现");
      assert.match(all.json["permission_note"], /先选槽位|不一致/);
      assert.equal(all.json["accepts_model"], false);

      const k1 = await api(booted, "GET", "/api/v1/harnesses/dsh/capabilities?slot=k1");
      assert.deepEqual(k1.json["permission_modes"], []);
      assert.match(k1.json["permission_note"], /0\.2\.2/);

      // 选 K1 + 只有 K2 支持的权限：建会话当场拒，不等发消息。
      const bad = await api(booted, "POST", "/api/v1/sessions", { harness: "dsh", harness_slot: "k1", permission_mode: "read-only" });
      assert.equal(bad.status, 400, JSON.stringify(bad.json));
      assert.match(JSON.stringify(bad.json), /k1/);
      // 没选槽位 + 权限：告诉他先选槽位，并点名谁支持。
      const noSlot = await api(booted, "POST", "/api/v1/sessions", { harness: "dsh", permission_mode: "read-only" });
      assert.equal(noSlot.status, 400);
      assert.match(JSON.stringify(noSlot.json), /k2/);
      // 编出来的 plan-mode、不存在的槽位、传不进的模型，全当场拒。
      for (const body of [
        { harness: "dsh", harness_slot: "k2", permission_mode: "plan-mode" },
        { harness: "dsh", harness_slot: "不存在" },
        { harness: "dsh", model: "deepseek-x" },
        { harness: "dsh", effort: "high" },
      ]) {
        const res = await api(booted, "POST", "/api/v1/sessions", body);
        assert.equal(res.status, 400, `${JSON.stringify(body)} → ${JSON.stringify(res.json)}`);
      }
      const good = await api(booted, "POST", "/api/v1/sessions", { harness: "dsh", harness_slot: "k2", permission_mode: "read-only" });
      assert.equal(good.status, 201, JSON.stringify(good.json));
      // 改会话也验：把 K2 会话的权限改成编的档位要被拦。
      const patched = await api(booted, "PATCH", `/api/v1/sessions/${good.json["session"].id}`, { permission_mode: "plan-mode" });
      assert.equal(patched.status, 400);
    } finally { await booted.app.close(); }
  });

  it("目录为空也能手填模型（BUG-A5-1），effort auto 当场拒", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-a5-handfill-"));
    const booted = await boot(dir, writeReporter(dir));
    try {
      const catalog = await api(booted, "GET", "/api/v1/harnesses/cc-haha/model-catalog");
      assert.equal(catalog.json["accepts_model"], true);
      assert.equal(catalog.json["handfill_allowed"], true);
      const dshCatalog = await api(booted, "GET", "/api/v1/harnesses/dsh/model-catalog");
      assert.equal(dshCatalog.json["handfill_allowed"], false);
      assert.match(dshCatalog.json["unavailable_reason"], /--model/);
      const auto = await api(booted, "POST", "/api/v1/sessions", { harness: "cc-haha", effort: "auto" });
      assert.equal(auto.status, 400);
      assert.match(JSON.stringify(auto.json), /ultracode/);
      const caps = await api(booted, "GET", "/api/v1/harnesses/cc-haha/capabilities");
      assert.deepEqual(caps.json["efforts"], ["low", "medium", "high", "xhigh", "max", "ultracode"]);
    } finally { await booted.app.close(); }
  });
});

describe("A5 设置保存真生效链路", () => {
  it("界面请求→拉目录→设默认→重启→子进程收到新模型和地址，Key 全程不回显", async () => {
    // 本机真上游：/models 带鉴权检查，证明 Key 真的从凭据库进了请求头。
    let sawKey = false;
    const upstream = createServer((request, response) => {
      sawKey = request.headers["x-api-key"] === FAKE_KEY;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "MiniMax-M3.1-Flash" }, { id: "MiniMax-M4" }] }));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const port = (upstream.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const dir = mkdtempSync(join(tmpdir(), "nxc-a5-chain-"));
    const script = writeReporter(dir);
    let booted = await boot(dir, script);
    const seen: string[] = [];
    const record = <T extends { status: number; json: Record<string, any> }>(r: T): T => { seen.push(JSON.stringify(r.json)); return r; };
    try {
      const { providerId, instanceId } = await setupInstance(booted, baseUrl);
      const fetched = record(await api(booted, "POST", `/api/v1/providers/${providerId}/models/fetch`, {}));
      assert.equal(fetched.status, 200, JSON.stringify(fetched.json));
      assert.equal(sawKey, true, "上游没收到 Key，拉目录就是假的");
      const models = fetched.json["provider"].models as any[];
      // A5 修的两个 bug：source 是合法枚举；上游没回的手填条目还在。
      assert.ok(models.every((m) => ["provider_models", "user_entered", "bundled", "official_api"].includes(m.source)));
      assert.equal(models.find((m) => m.id === "MiniMax-M4").source, "provider_models");
      assert.equal(models.find((m) => m.id === "hand-only").source, "user_entered");
      assert.equal(models.find((m) => m.id === "hand-only").context_tokens, 512000);
      assert.ok(fetched.json["provider"].models_fetched_at !== null);

      record(await api(booted, "PATCH", `/api/v1/providers/${providerId}`, { default_model: "MiniMax-M4" }));
      record(await api(booted, "PATCH", `/api/v1/instances/${instanceId}`, {
        defaults: { model: "MiniMax-M3.1-Flash", effort: "xhigh", permission_preset: "plan" },
      }));
      const catalog = record(await api(booted, "GET", `/api/v1/instances/${instanceId}/model-catalog`));
      assert.equal(catalog.json["entries"].length, 3);
      assert.ok(!catalog.json["entries"].some((m: any) => m.id === "grok-4.7"), "挂了供应商不许把包内 grok 混进目录");
      const effective = record(await api(booted, "GET", `/api/v1/instances/${instanceId}/effective-config`));
      const modelValue = (effective.json["values"] as any[]).find((v) => v.key === "model");
      assert.equal(modelValue.value, "MiniMax-M3.1-Flash");
      assert.equal(modelValue.source, "instance", "实例默认盖过供应商默认，来源要说对");
      const keyValue = (effective.json["values"] as any[]).find((v) => v.key === "credential");
      assert.match(keyValue.value, /····9876/);
      // 第三阶段接缝：C10 接管状态进有效配置，设置页不用再去记忆页对。
      const takeoverValue = (effective.json["values"] as any[]).find((v) => v.key === "memory_takeover");
      assert.ok(takeoverValue !== undefined, "有效配置里没有记忆接管");
      assert.match(takeoverValue.value, /有限接入|原生记忆冲突|未授权|完整接管/);
      assert.match(takeoverValue.value, /兼容模式/);
      const permissionValue = (effective.json["values"] as any[]).find((v) => v.key === "permission");
      assert.match(permissionValue.value, /原生档 plan/);
      const terminal = record(await api(booted, "GET", `/api/v1/instances/${instanceId}/terminal-command`));
      assert.ok(!JSON.stringify(terminal.json).includes(FAKE_KEY));

      await booted.app.close();
      booted = await boot(dir, script);
      record(await api(booted, "POST", "/api/v1/credentials/vault/unlock", { passphrase: "passphrase-123" }));
      const session = record(await api(booted, "POST", `/api/v1/instances/${instanceId}/sessions`, { title: "A5 链路" }));
      assert.equal(session.status, 201, JSON.stringify(session.json));
      const sent = record(await api(booted, "POST", `/api/v1/sessions/${session.json["session"].id}/messages`, { text: "你好" }));
      assert.equal(sent.status, 202, JSON.stringify(sent.json));
      let report: Record<string, any> | null = null;
      for (let i = 0; i < 200 && report === null; i += 1) {
        const events = await api(booted, "GET", `/api/v1/events?after_seq=0&limit=1000&session_id=${session.json["session"].id}`);
        seen.push(JSON.stringify(events.json));
        const text = (events.json["events"] as any[]).map((e) => JSON.stringify(e.data)).find((l) => l.includes("REPORT:"));
        if (text) report = JSON.parse(/REPORT:(\{.*?\})"/.exec(text.replace(/\\"/g, '"'))![1]!);
        else await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(report !== null, "子进程没报告");
      assert.equal(report!["model_arg"], "MiniMax-M3.1-Flash", "设置里改的模型没传到适配器参数");
      assert.equal(report!["base_url"], baseUrl);
      assert.equal(report!["key_matches"], true);
      assert.equal(seen.join("").includes(FAKE_KEY), false, "某个响应回显了 Key");
    } finally {
      await booted.app.close();
      upstream.close();
    }
  });

  it("连接测试三档分开报；真实调用没确认绝不真跑，确认后进账本", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-a5-test3-"));
    const booted = await boot(dir, writeReporter(dir));
    try {
      const { instanceId } = await setupInstance(booted, "https://api.example.invalid/v1");
      await api(booted, "PATCH", `/api/v1/instances/${instanceId}`, { defaults: { model: "hand-only" } });
      const local = await api(booted, "POST", `/api/v1/instances/${instanceId}/connection-test`, { tier: "local" });
      assert.equal(local.status, 200, JSON.stringify(local.json));
      assert.match(local.json["summary"], /不证明能跑|先修/);
      // 本地档先说清启动闸：兼容模式是 warn，严格模式同一条会是 fail。
      const takeoverCheck = (local.json["checks"] as any[]).find((c) => c.id === "memory_takeover");
      assert.ok(takeoverCheck !== undefined, "连接测试本地档没有记忆接管检查");
      assert.equal(takeoverCheck.state, "warn");
      booted.app.memoryTakeover.patchSettings({ default_mode: "strict" });
      const strictLocal = await api(booted, "POST", `/api/v1/instances/${instanceId}/connection-test`, { tier: "local" });
      assert.equal((strictLocal.json["checks"] as any[]).find((c) => c.id === "memory_takeover").state, "fail");
      booted.app.memoryTakeover.patchSettings({ default_mode: "compat" });
      const auth = await api(booted, "POST", `/api/v1/instances/${instanceId}/connection-test`, { tier: "auth" });
      assert.match(JSON.stringify(auth.json), /只证明钥匙在|末四位/);

      const sessionsBefore = (await api(booted, "GET", "/api/v1/sessions")).json["sessions"].length;
      const unconfirmed = await api(booted, "POST", `/api/v1/instances/${instanceId}/connection-test`, { tier: "real_call" });
      assert.equal(unconfirmed.json["verdict"], "needs_confirmation");
      assert.equal(unconfirmed.json["real_call"], null);
      assert.match(unconfirmed.json["cost_note"], /花一小笔|账本/);
      assert.equal((await api(booted, "GET", "/api/v1/sessions")).json["sessions"].length, sessionsBefore, "没确认却建了会话");

      const real = await api(booted, "POST", `/api/v1/instances/${instanceId}/connection-test`, { tier: "real_call", confirm_real_call: true });
      assert.equal(real.json["verdict"], "pass", JSON.stringify(real.json));
      assert.ok(real.json["real_call"].budget_receipt_id);
      assert.equal(real.json["real_call"].usage.output_tokens, 7);
      const receipt = booted.app.store.db
        .prepare("SELECT id FROM usage_receipts WHERE id = ?")
        .get(real.json["real_call"].budget_receipt_id) as { id: string } | undefined;
      assert.ok(receipt !== undefined, "账本里查不到收据，真实调用就是白跑");
    } finally { await booted.app.close(); }
  });
});

describe("A5 原生积累、成员实例与全局默认", () => {
  it("导入逐项预览：skills 和规则能搬，凭据/配置/记忆点名不搬", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-a5-native-"));
    const booted = await boot(dir, writeReporter(dir));
    try {
      const { instanceId } = await setupInstance(booted, "https://api.example.invalid/v1");
      const source = join(dir, "native-home");
      mkdirSync(join(source, "skills", "红石助手"), { recursive: true });
      writeFileSync(join(source, "skills", "红石助手", "SKILL.md"), "# 红石\n");
      writeFileSync(join(source, "skills", "红石助手", "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(join(source, "skills", "红石助手", "auth.json"), "{\"token\":\"藏在技能里的\"}");
      mkdirSync(join(source, "memory"), { recursive: true });
      writeFileSync(join(source, "memory", "m.md"), "原生记忆");
      writeFileSync(join(source, "settings.json"), "{\"env\":{\"ANTHROPIC_API_KEY\":\"不该被读\"}}");
      writeFileSync(join(source, "CLAUDE.md"), "我的规则");

      const before = await api(booted, "GET", `/api/v1/instances/${instanceId}/native-assets`);
      assert.equal((before.json["groups"] as any[]).find((g) => g.kind === "skills").state, "empty");
      const plan = await api(booted, "POST", `/api/v1/instances/${instanceId}/native-assets/import/plan`, { source_path: source });
      assert.equal(plan.status, 200, JSON.stringify(plan.json));
      const items = plan.json["plan"].items as any[];
      assert.ok(items.some((i) => i.relative_path === "skills/红石助手" && i.contains_executables === true));
      assert.ok(items.some((i) => i.relative_path === "CLAUDE.md"));
      const skipped = plan.json["plan"].skipped as any[];
      assert.ok(skipped.some((s) => s.relative_path === "settings.json"));
      assert.ok(!JSON.stringify(plan.json).includes("不该被读"));

      const escape = await api(booted, "POST", `/api/v1/native-import/${plan.json["plan"].id}/confirm`, { relative_paths: ["../外面"] });
      assert.equal(escape.status, 400, "清单外的路径不许自己拼");
      const done = await api(booted, "POST", `/api/v1/native-import/${plan.json["plan"].id}/confirm`,
        { relative_paths: ["skills/红石助手", "CLAUDE.md"] });
      assert.equal(done.status, 200, JSON.stringify(done.json));
      const instance = (await api(booted, "GET", `/api/v1/instances/${instanceId}`)).json["instance"];
      assert.ok(existsSync(join(instance.home_path, "skills", "红石助手", "SKILL.md")));
      assert.equal(existsSync(join(instance.home_path, "skills", "红石助手", "auth.json")), false, "藏在技能里的凭据也不许搬");
      assert.equal(readFileSync(join(instance.home_path, "CLAUDE.md"), "utf8"), "我的规则");
      const after = await api(booted, "GET", `/api/v1/instances/${instanceId}/native-assets`);
      assert.equal((after.json["groups"] as any[]).find((g) => g.kind === "skills").count, 1);
      assert.ok((after.json["rules"].files as any[]).some((f) => f.exists === true));
    } finally { await booted.app.close(); }
  });

  it("成员绑实例同时绑会话；全局默认真持久化，实例删了自动回退", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-a5-member-"));
    const booted = await boot(dir, writeReporter(dir));
    try {
      const { instanceId } = await setupInstance(booted, "https://api.example.invalid/v1");
      // 成员会话先按实例建出来再解绑，模拟团队里已有的全局目录会话。
      const session = await api(booted, "POST", `/api/v1/instances/${instanceId}/sessions`, { title: "成员会话" });
      assert.equal(session.status, 201, JSON.stringify(session.json));
      const sessionId = session.json["session"].id as string;
      await api(booted, "DELETE", `/api/v1/sessions/${sessionId}/instance`);
      assert.equal((await api(booted, "GET", `/api/v1/sessions/${sessionId}/instance`)).json["instance_id"], null);
      const now = new Date().toISOString();
      booted.app.store.db.prepare("INSERT INTO teams (id,name,parent_session_id,status,lead_member_id,max_messages,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
        .run("team-a5", "A5 队", sessionId, "active", null, 100, now, now);
      booted.app.store.db.prepare(`INSERT INTO team_members (id,team_id,name,role,harness_id,harness_slot,harness_profile,model,effort,permission_mode,writable_scope_json,status,session_id,last_error_json,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run("member-a5", "team-a5", "工人", "member", "cc-haha", null, null, null, null, null, null, "idle", sessionId, null, now, now);

      const bound = await api(booted, "PUT", "/api/v1/team-members/member-a5/instance", { instance_id: instanceId });
      assert.equal(bound.status, 200, JSON.stringify(bound.json));
      assert.equal(bound.json["session_bound"], true);
      assert.equal((await api(booted, "GET", `/api/v1/sessions/${sessionId}/instance`)).json["instance_id"], instanceId);

      const defaults = await api(booted, "PATCH", "/api/v1/settings/defaults", { default_instance_id: instanceId, config_history_keep: 5 });
      assert.equal(defaults.json["defaults"].default_instance_id, instanceId);
      assert.equal(defaults.json["defaults"].config_history_keep, 5);
      // 历史保留版数真被读：应用 8 次只剩 5 版。
      for (let i = 0; i < 8; i += 1) {
        await api(booted, "PATCH", `/api/v1/instances/${instanceId}`, { defaults: { model: `m-${i}` } });
      }
      const history = await api(booted, "GET", `/api/v1/instances/${instanceId}/managed-config/history`);
      assert.ok((history.json["versions"] as any[]).length <= 5, `历史有 ${(history.json["versions"] as any[]).length} 版，设置没被读`);

      // 还绑着会话时删不掉（A4 的保护），先解绑成员。
      assert.equal((await api(booted, "DELETE", `/api/v1/instances/${instanceId}`)).status, 409);
      await api(booted, "DELETE", "/api/v1/team-members/member-a5/instance");
      assert.equal((await api(booted, "DELETE", `/api/v1/instances/${instanceId}`)).status, 200);
      assert.equal((await api(booted, "GET", "/api/v1/settings/defaults")).json["defaults"].default_instance_id, null);
      assert.ok(readdirSync(dir).length > 0);
    } finally { await booted.app.close(); }
  });
});
