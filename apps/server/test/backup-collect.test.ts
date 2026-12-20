import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { SessionRow, TurnRow } from "../src/db.js";
import { Store } from "../src/db.js";
import { collectBackup, type CollectResult } from "../src/backup/collect.js";
import { SecretScanner } from "../src/backup/secret-content.js";

function skipped(result: CollectResult): { harness_id: string; category: string; reason: string }[] {
  return result.manifest["skipped"] as { harness_id: string; category: string; reason: string }[];
}

function excluded(result: CollectResult): { harness_id: string; path: string }[] {
  return result.manifest["redacted_secrets"] as { harness_id: string; path: string }[];
}

function summary(result: CollectResult): { harness_id: string; sessions: number; turns: number; events: number; bytes: number }[] {
  return result.manifest["session_summary"] as { harness_id: string; sessions: number; turns: number; events: number; bytes: number }[];
}
import { resolvePreset } from "../src/backup/presets.js";

const root = mkdtempSync(join(tmpdir(), "nexuscore-collect-"));
after(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 上临时目录偶发被占用，不影响断言。
  }
});

const SECRET = "sk-COLLECT-VALUE-9f3a";

function write(path: string, body: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body, "utf8");
}

function fixture(): { dataDir: string; homeDir: string; store: Store } {
  const id = Math.random().toString(16).slice(2);
  const dataDir = join(root, `data-${id}`);
  const homeDir = join(root, `home-${id}`);
  const dshHome = join(dataDir, "dsh-home");
  mkdirSync(dataDir, { recursive: true });
  const db = new Store(dataDir);
  db.setKv("onboarding.dismissed", "true", "t0");
  db.setKv("provider_api_key", SECRET, "t0");

  write(
    join(dataDir, "harness", "dsh", "slots.json"),
    JSON.stringify({
      slots: [{ id: "slot-a", root: join(dataDir, "slot-root"), dsh_home: dshHome, version: "0.3.0" }],
    }),
  );
  write(
    join(dshHome, "profiles", "headless", "package.json"),
    JSON.stringify({ dependencies: { "cordis-plugin": "1.2.3" }, devDependencies: { "dev-plugin": "0.1.0" } }),
  );
  write(join(dshHome, "profiles", "headless", "cordis.patch.yml"), `name: cordis\ntoken: ${SECRET}\n`);
  write(join(dshHome, "profiles", "headless", "package-lock.json"), "{}\n");

  write(join(homeDir, ".claude", "cc-haha", "providers.json"), JSON.stringify({ apiKey: SECRET, model: "grok" }));
  write(join(homeDir, ".claude", "cc-haha", "settings.json"), JSON.stringify({ effort: "high" }));
  write(join(homeDir, ".claude", "cc-haha", "grok-oauth.json"), JSON.stringify({ token: SECRET }));
  write(join(homeDir, ".minimax", "config.yaml"), `model: m2\napiKey: ${SECRET}\n# keep\n`);
  write(join(homeDir, ".minimax", "auth.json"), JSON.stringify({ token: SECRET }));
  write(join(homeDir, ".minimax", "skills", "demo", "SKILL.md"), "skill body\n");
  write(join(homeDir, ".minimax", "memory", "note.md"), "memory body\n");
  write(join(homeDir, ".codex", "config.toml"), `model = "gpt"\ntoken = "${SECRET}"\n`);
  write(join(homeDir, ".codex", "auth.json"), JSON.stringify({ token: SECRET }));
  write(join(homeDir, ".codex", "prompts", "a.md"), "prompt body\n");
  write(join(homeDir, ".codex", "skills", "s.md"), "codex skill\n");
  write(join(homeDir, ".claude", "settings.json"), JSON.stringify({ theme: "dark", password: SECRET }));
  write(join(homeDir, ".claude", "commands", "c.md"), "command\n");
  write(join(homeDir, ".claude", "skills", "k.md"), "claude skill\n");
  write(join(homeDir, ".claude", "memory", "m.md"), "claude memory\n");
  write(join(homeDir, ".claude", ".credentials.json"), JSON.stringify({ token: SECRET }));
  write(join(homeDir, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ theme: "light" }));
  return { dataDir, homeDir, store: db };
}

function text(files: { path: string; data: Buffer }[], path: string): string {
  const found = files.find((file) => file.path === path);
  assert.ok(found, path);
  return found.data.toString("utf8");
}

function hasSecret(files: { data: Buffer }[]): boolean {
  return files.some((file) => file.data.toString("utf8").includes(SECRET));
}

describe("内容扫描", () => {
  it("结构道认单独的 key、嵌套和数组，形态道认藏在普通字符串里的钥匙", () => {
    const scanner = new SecretScanner(false);
    const clean = scanner.scanJsonValue("x.json", {
      model: "grok", key: SECRET, nested: { token: SECRET, list: [{ password: SECRET, ok: 1 }] },
      note: `工具输出里漏的 ${SECRET}`, keyboard: "us", input_tokens: 123456,
    }) as Record<string, unknown>;
    assert.equal(JSON.stringify(clean).includes(SECRET), false);
    assert.equal(clean["keyboard"], "us");
    assert.equal(clean["input_tokens"], 123456);
    assert.ok(scanner.findings.length >= 4);
  });

  it("TOML 内联表、YAML、env 都扫，注释和普通行留下", () => {
    const scanner = new SecretScanner(false);
    const toml = scanner.scanText("c.toml", `provider = { key = "${SECRET}", model = "gpt" }\nname = "ok"\n`);
    assert.equal(toml.includes(SECRET), false);
    assert.ok(toml.includes('model = "gpt"'));
    const yaml = scanner.scanText("c.yaml", `# head\nmodel: grok\napiKey: ${SECRET}\n`);
    assert.equal(yaml.includes(SECRET), false);
    assert.ok(yaml.includes("# head"));
  });

  it("坏 JSON 整份当秘密：无密码不入包，含密钥抽进秘密清单", () => {
    const bad = Buffer.from(`{ "apiKey": "${SECRET}", `);
    assert.equal(new SecretScanner(false).scanFile("x.json", bad, "json"), null);
    const including = new SecretScanner(true);
    const marker = including.scanFile("x.json", bad, "json")!.toString("utf8");
    assert.ok(marker.startsWith("__NEXUSCORE_SECRET_"));
    assert.ok(Object.values(including.substitutions)[0]!.includes(SECRET));
  });
});

describe("采集", () => {
  it("预设 1 全量：无会话、无密钥值、有 dsh 插件清单和 app_settings", async () => {
    const fx = fixture();
    const result = await collectBackup({
      ...fx,
      scope: { mode: "all", harnesses: [] },
      preset: resolvePreset({ preset: "settings" }, []),
      include_sessions: false,
      now: () => "2026-12-18T00:00:00.000Z",
    });
    assert.equal(result.files.some((file) => file.path.startsWith("payload/sessions/")), false);
    assert.equal(result.files.some((file) => file.path.startsWith("payload/secrets/")), false);
    assert.equal(hasSecret(result.files), false);
    assert.ok(excluded(result).some((item) => item.path.includes("providers.json")));
    assert.ok(excluded(result).length > 0);
    const yaml = text(result.files, "payload/external/mcode/.minimax/config.yaml");
    assert.equal(yaml.includes(SECRET), false);
    assert.equal(yaml.includes("model: m2"), true);
    const toml = text(result.files, "payload/external/codex/.codex/config.toml");
    assert.equal(toml.includes(SECRET), false);
    assert.equal(text(result.files, "payload/external/codex/.codex/prompts/a.md").includes("prompt body"), true);
    assert.equal(result.files.some((file) => file.path.includes("/skills/") || file.path.includes("/memory/")), false);
    const plugins = JSON.parse(text(result.files, "payload/dsh-plugins/manifest.json")) as {
      slot_id: string;
      profiles: { profile: string; plugins: { name: string; version: string }[] }[];
    }[];
    assert.equal(plugins[0]?.slot_id, "slot-a");
    assert.equal(plugins[0]?.profiles[0]?.profile, "headless");
    assert.deepEqual(plugins[0]?.profiles[0]?.plugins, [
      { name: "cordis-plugin", version: "1.2.3" },
      { name: "dev-plugin", version: "0.1.0" },
    ]);
    assert.equal(result.dsh_plugins[0]?.slot_id, "slot-a");
    assert.equal(text(result.files, "payload/dsh-plugins/slot-a/headless/cordis.patch.yml").includes(SECRET), false);
    const kv = text(result.files, "payload/app_settings/kv.json");
    assert.equal(kv.includes("onboarding.dismissed"), true);
    assert.equal(kv.includes(SECRET), false);
    assert.equal(result.manifest.contains_secrets, false);
    assert.equal(result.manifest.include_sessions, false);
    assert.deepEqual(result.manifest.session_summary, []);
    assert.equal(result.manifest.entries.length, result.files.length);
    fx.store.close();
  });

  it("预设 2 采集技能记忆提示词，仍无密钥", async () => {
    const fx = fixture();
    const result = await collectBackup({
      ...fx,
      scope: { mode: "all", harnesses: [] },
      preset: resolvePreset({ preset: "standard" }, []),
      include_sessions: false,
    });
    assert.equal(text(result.files, "payload/external/mcode/.minimax/skills/demo/SKILL.md").includes("skill body"), true);
    assert.equal(text(result.files, "payload/external/mcode/.minimax/memory/note.md").includes("memory body"), true);
    assert.equal(text(result.files, "payload/external/codex/.codex/prompts/a.md").includes("prompt body"), true);
    assert.equal(hasSecret(result.files), false);
    assert.equal(result.files.some((file) => file.path.startsWith("payload/secrets/")), false);
    assert.ok(skipped(result).some((item) => item.harness_id === "cc-haha" && item.category === "skills"));
    assert.ok(skipped(result).some((item) => item.harness_id === "codex" && item.category === "memory"));
    fx.store.close();
  });

  it("无损包：秘密进加密清单，OAuth 不进包，整库在", async () => {
    const fx = fixture();
    const result = await collectBackup({
      ...fx,
      scope: { mode: "all", harnesses: [] },
      preset: resolvePreset({ preset: "full" }, []),
      include_sessions: false,
    });
    assert.equal(result.manifest.contains_secrets, true);
    assert.equal(result.manifest.requires_password, true);
    const secretFiles = result.files.filter((file) => file.path.startsWith("payload/secrets/"));
    assert.ok(secretFiles.some((file) => file.data.toString("utf8").includes(SECRET)));
    // OAuth 登录态永远不进包，只记要重新登录。
    assert.equal(result.files.some((file) => /grok-oauth|auth\.json|\.credentials/.test(file.path)), false);
    const relogin = result.manifest["relogin_required"] as { harness_id: string }[];
    assert.ok(relogin.some((r) => r.harness_id === "cc-haha"));
    assert.ok(relogin.some((r) => r.harness_id === "claude-code"));
    // 无损包带整库。
    assert.ok(result.files.some((file) => file.path === "payload/database/nexuscore.json"));
    assert.equal(text(result.files, "payload/external/cc-haha/.claude/cc-haha/providers.json").includes(SECRET), false);
    assert.ok((result.manifest["secret_locations"] as unknown[]).length > 0);
    fx.store.close();
  });

  it("会话开关：打开写出三个 ndjson，关闭则没有", async () => {
    const dataDir = join(root, `sess-${Math.random().toString(16).slice(2)}`);
    const db = new Store(dataDir);
    const session: SessionRow = {
      id: "s1", title: "t", harness: "mock", harness_locked: 0, harness_session_id: null,
      harness_slot: null, harness_profile: null, model: null, effort: null, permission_mode: null,
      workspace_path: null, status: "idle", adapter_protocol_version: 1,
      created_at: "t1", updated_at: "t1",
    };
    db.insertSession(session);
    const turn: TurnRow = {
      id: "u1", session_id: "s1", ordinal: 1, user_item_id: "i1", user_text: "hi", status: "succeeded",
      harness_session_id: null, error_json: null, usage_json: null, started_at: "t1", ended_at: "t2",
      adapter_protocol_version: 1,
    };
    db.insertTurn(turn);
    db.appendEvent({ session_id: "s1", turn_id: "u1", ts: "t1", type: "a", data_json: '{"n":1}' });
    db.appendEvent({ session_id: "s1", turn_id: "u1", ts: "t2", type: "b", data_json: '{"n":2}' });
    const preset = resolvePreset({ preset: "settings" }, []);
    const on = await collectBackup({
      store: db, dataDir, homeDir: join(root, "empty-home"),
      scope: { mode: "harnesses", harnesses: ["mock"] }, preset, include_sessions: true,
    });
    for (const name of ["sessions.ndjson", "turns.ndjson", "events.ndjson"]) {
      const body = text(on.files, `payload/sessions/mock/${name}`).trim().split("\n");
      for (const line of body) JSON.parse(line);
      assert.equal(body.length, name === "events.ndjson" ? 2 : 1);
    }
    const events = text(on.files, "payload/sessions/mock/events.ndjson").trim().split("\n").map((line) => JSON.parse(line) as { seq: number });
    assert.ok(events[0]!.seq < events[1]!.seq);
    assert.deepEqual(summary(on), [{ harness_id: "mock", sessions: 1, turns: 1, events: 2, bytes: summary(on)[0]!.bytes }]);
    assert.equal(on.manifest.include_sessions, true);
    const off = await collectBackup({
      store: db, dataDir, homeDir: join(root, "empty-home"),
      scope: { mode: "harnesses", harnesses: ["mock"] }, preset, include_sessions: false,
    });
    assert.equal(off.files.some((file) => file.path.startsWith("payload/sessions/")), false);
    assert.deepEqual(off.manifest.session_summary, []);
    db.close();
  });

  it("scope 只含 cc-haha 时不带别的 harness 和 app_settings", async () => {
    const fx = fixture();
    const result = await collectBackup({
      ...fx,
      scope: { mode: "harnesses", harnesses: ["cc-haha"] },
      preset: resolvePreset({ preset: "standard" }, []),
      include_sessions: false,
    });
    assert.ok(result.files.every((file) => file.path.includes("/cc-haha/")));
    assert.equal(result.files.some((file) => file.path.includes("/dsh/") || file.path.includes("/mcode/")), false);
    assert.equal(result.files.some((file) => file.path.startsWith("payload/app_settings/")), false);
    fx.store.close();
  });

  it("缺外部文件只记 skipped，不抛错", async () => {
    const dataDir = join(root, `bare-${Math.random().toString(16).slice(2)}`);
    const db = new Store(dataDir);
    const result = await collectBackup({
      store: db, dataDir, homeDir: join(root, "nowhere"),
      scope: { mode: "harnesses", harnesses: ["codex", "mcode"] },
      preset: resolvePreset({ preset: "standard" }, []),
      include_sessions: false,
    });
    assert.ok(skipped(result).some((item) => item.reason.includes("不存在")));
    assert.ok(Array.isArray(result.files));
    db.close();
  });

  it("dsh 没有槽位时 plugins 记 skipped", async () => {
    const dataDir = join(root, `noslot-${Math.random().toString(16).slice(2)}`);
    const db = new Store(dataDir);
    const result = await collectBackup({
      store: db, dataDir, homeDir: join(root, "nowhere"),
      scope: { mode: "harnesses", harnesses: ["dsh"] },
      preset: resolvePreset({ preset: "settings" }, []),
      include_sessions: false,
    });
    assert.ok(skipped(result).some((item) => item.harness_id === "dsh" && item.category === "plugins" && item.reason.includes("没有槽位")));
    assert.equal(result.files.some((file) => file.path.includes("plugins/manifest.json")), false);
    db.close();
  });

  it("超过 5MB 的文件和大目录符号链接被跳过", async () => {
    const dataDir = join(root, `big-${Math.random().toString(16).slice(2)}`);
    const homeDir = join(root, `bighome-${Math.random().toString(16).slice(2)}`);
    const db = new Store(dataDir);
    const skills = join(homeDir, ".minimax", "skills");
    mkdirSync(skills, { recursive: true });
    writeFileSync(join(skills, "huge.md"), Buffer.alloc(5 * 1024 * 1024 + 1));
    try {
      symlinkSync(skills, join(skills, "loop"));
    } catch {
      // 没有建符号链接的权限时跳过这一支。
    }
    const result = await collectBackup({
      store: db, dataDir, homeDir,
      scope: { mode: "harnesses", harnesses: ["mcode"] },
      preset: resolvePreset({ preset: "standard" }, []),
      include_sessions: false,
    });
    assert.ok(skipped(result).some((item) => item.reason.includes("5MB")));
    assert.equal(result.files.some((file) => file.path.endsWith("huge.md")), false);
    db.close();
  });
});
