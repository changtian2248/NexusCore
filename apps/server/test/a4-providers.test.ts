import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { assembleChildEnv, declaredEnvProblem } from "../src/adapters/child-env.js";
import { readCleanupQueue, removeTempFile, retryQueuedCleanups, writeRestrictedTemp } from "../src/adapters/temp-files.js";
import { CredentialService } from "../src/credentials/service.js";
import { Store } from "../src/db.js";
import { HttpError } from "../src/errors.js";
import { ProviderService, type ProviderServiceOptions } from "../src/providers/service.js";
import { yamlHasProviderApiKey } from "../src/providers/yaml-lite.js";

/**
 * A4 供应商 / 实例 / 受管配置。真数据库、真文件、真加密库，
 * 只有上游是假地址假钥匙——真实供应商调用等平台地址到手再做，
 * 这里不拿假钥匙冒充端到端。
 */

const FAKE_KEY = "sk-fake-a4-provider-0123456789wxyz";

function setup(options: ProviderServiceOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nxc-a4-"));
  const store = new Store(dir);
  const credentials = new CredentialService(store, dir, { backend: "passphrase_vault", env: {} });
  credentials.initialize("passphrase-123");
  const providers = new ProviderService(store, dir, credentials, options);
  return { dir, store, credentials, providers };
}

function anthropicProvider(providers: ProviderService, name = "中转") {
  return providers.createProvider({
    name,
    protocol: "anthropic_compat",
    base_url: "https://api.example.invalid/v1",
    api_key: FAKE_KEY,
    default_model: "model-a",
    models: [
      {
        id: "model-a", label: "Model A", source: "user_entered", context_tokens: 200000,
        max_output_tokens: 8192, multimodal: true, efforts: ["low", "high"], is_default: true,
      },
    ],
  });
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

describe("供应商与实例对象", () => {
  it("官方订阅是特殊供应商：不可删、不可改 Base URL、配置面是登录", () => {
    const { providers } = setup();
    const official = providers.listProviders().filter((p) => p.official);
    assert.deepEqual(official.map((p) => p.official_harness).sort(), ["antigravity", "cc-haha", "claude-code", "codex", "mcode"]);
    assert.throws(() => providers.deleteProvider("official:codex"), /删不掉/);
    assert.throws(() => providers.patchProvider("official:codex", { base_url: "https://x.invalid" }), /官方订阅不是自定义供应商/);
    assert.throws(() => providers.putProviderCredential("official:codex", FAKE_KEY), /不收 API Key/);
    // 模型目录可以填——那本来就是订阅的配置面。
    const patched = providers.patchProvider("official:codex", { default_model: "gpt-x" });
    assert.equal(patched.provider.default_model, "gpt-x");
  });

  it("多实例引用同一供应商，删供应商列出引用者、不留悬空", () => {
    const { providers } = setup();
    const provider = anthropicProvider(providers);
    const a = providers.createInstance({ name: "cc 甲", harness: "cc-haha", provider_id: provider.id });
    const b = providers.createInstance({ name: "cc 乙", harness: "cc-haha", provider_id: provider.id });
    const c = providers.createInstance({ name: "claude 甲", harness: "claude-code", provider_id: provider.id });
    assert.equal(providers.getProvider(provider.id).instance_count, 3);
    // 同一 Harness 两个实例，各自的 home。
    assert.notEqual(a.home_path, b.home_path);
    assert.ok(existsSync(join(a.home_path!, "settings.json")));

    try {
      providers.deleteProvider(provider.id);
      assert.fail("该拒");
    } catch (error) {
      assert.ok(error instanceof HttpError && error.status === 409);
      assert.equal((error.details["instances"] as unknown[]).length, 3);
    }
    for (const instance of [a, b, c]) providers.deleteInstance(instance.id);
    assert.deepEqual(providers.deleteProvider(provider.id), { deleted: provider.id });
  });

  it("没验过的组合在门口就拒，不等运行", () => {
    const { providers } = setup();
    const anthropic = anthropicProvider(providers);
    // AG 只认 Google OAuth（A2 实测），不给它造 API Key 路径。
    assert.throws(
      () => providers.createInstance({ name: "ag", harness: "antigravity", provider_id: anthropic.id }),
      /不支持 anthropic_compat/,
    );
    assert.throws(
      () => providers.createInstance({ name: "错家", harness: "codex", provider_id: "official:claude-code" }),
      /挂不到 codex/,
    );
    const scoped = providers.createProvider({
      name: "只给 mcode", protocol: "openai_compat", base_url: "https://x.invalid/v1", harness_scope: ["mcode"],
    });
    assert.throws(
      () => providers.createInstance({ name: "越界", harness: "codex", provider_id: scoped.id }),
      /适用范围/,
    );
    // URL 里带密码等于把秘密写进数据库。
    assert.throws(
      () => providers.createProvider({ name: "脏 URL", protocol: "openai_compat", base_url: "https://user:pass@x.invalid/v1" }),
      /不能带用户名密码/,
    );
    // 声明变量是明文存的，Key 不许从这个口子绕。
    assert.throws(
      () => providers.createInstance({ name: "绕", harness: "cc-haha", provider_id: anthropic.id, declared_env: { MY_API_KEY: FAKE_KEY } }),
      /看着像秘密/,
    );
  });

  it("克隆换供应商：新 ID、新 home，原实例不动", () => {
    const { providers } = setup();
    const one = anthropicProvider(providers, "甲站");
    const two = anthropicProvider(providers, "乙站");
    const source = providers.createInstance({ name: "原", harness: "cc-haha", provider_id: one.id });
    const clone = providers.cloneInstance(source.id, "克隆", two.id);
    assert.notEqual(clone.id, source.id);
    assert.notEqual(clone.home_path, source.home_path);
    assert.equal(providers.getInstance(source.id).provider_id, one.id);
    assert.equal(clone.provider_id, two.id);
  });

  it("凭据从外部文件导入：明文不经过调用方，权限太松会警告", () => {
    const { dir, providers, credentials } = setup();
    const provider = providers.createProvider({ name: "平台", protocol: "openai_compat", base_url: "https://x.invalid/v1" });
    const envFile = join(dir, "platform.env");
    writeFileSync(envFile, `# 注释\nexport PLATFORM_API_KEY="${FAKE_KEY}"\nOTHER=1\n`, { mode: 0o644 });
    const result = providers.importProviderCredential(provider.id, { kind: "env_file", path: envFile, variable: "PLATFORM_API_KEY" });
    assert.equal(result.credential.last4, FAKE_KEY.slice(-4));
    // 权限太松的警告靠 POSIX 模式位判断，Windows 上没有这个信号，不装有。
    if (process.platform !== "win32") assert.match(result.warnings.join(""), /chmod 600/);
    assert.equal(credentials.resolve(result.credential.ref), FAKE_KEY);
    assert.throws(
      () => providers.importProviderCredential(provider.id, { kind: "env_file", path: envFile, variable: "NOPE" }),
      /没有 NOPE/,
    );
  });
});

describe("受管配置流水线", () => {
  it("mcode YAML 保注释保未知字段，持久文件里没有钥匙", () => {
    const { dir, providers } = setup();
    const provider = providers.createProvider({
      name: "MiniMax 平台", protocol: "openai_compat", base_url: "https://api.example.invalid/v1",
      api_key: FAKE_KEY, default_model: "M3.1-flash",
      models: [{ id: "M3.1-flash", label: "M3.1 Flash", source: "user_entered", context_tokens: 512000, max_output_tokens: null, multimodal: null, efforts: [] }],
    });
    const instance = providers.createInstance({ name: "mcode 甲", harness: "mcode", provider_id: provider.id });
    const path = join(instance.home_path!, "config.yaml");
    const first = readFileSync(path, "utf8");
    assert.match(first, /baseURL: https:\/\/api\.example\.invalid\/v1/);
    assert.match(first, /defaultModel: custom_provider:minimax-[a-z0-9]+\/M3\.1-flash/);
    assert.equal(first.includes(FAKE_KEY), false, "持久文件不许有钥匙");
    assert.equal(first.includes("apiKey"), false);

    // 用户在文件里加注释和未知字段，然后走漂移「以外部为准」再重新应用。
    const edited = `${first}\n# 我自己的注释，别删\nmyOwnSetting:\n  theme: dark # 深色\n`;
    writeFileSync(path, edited);
    const plan = providers.managedConfigPlan(instance.id);
    assert.equal(plan.files[0]!.drift, "external_change");
    assert.equal(plan.drift_choices.length, 3);
    providers.applyManagedConfig(instance.id, { drift_resolution: "accept_external" });
    providers.patchProvider(provider.id, { default_model: "M3.1-flash", base_url: "https://api2.example.invalid/v1" });
    const after = readFileSync(path, "utf8");
    assert.match(after, /我自己的注释，别删/);
    assert.match(after, /theme: dark # 深色/);
    assert.match(after, /api2\.example\.invalid/);
    assert.deepEqual(scanTree(dir, FAKE_KEY), [], "整个数据目录都查不到钥匙");
  });

  it("漂移三选一：不选就 409，恢复受管留历史，手动合并要校验", () => {
    const { providers } = setup();
    const provider = anthropicProvider(providers);
    const instance = providers.createInstance({ name: "cc", harness: "cc-haha", provider_id: provider.id });
    const path = join(instance.home_path!, "settings.json");
    const original = readFileSync(path, "utf8");

    const external = JSON.parse(original) as Record<string, unknown>;
    external["model"] = "外部改的模型";
    external["myUnknown"] = { keep: true };
    writeFileSync(path, JSON.stringify(external, null, 2));

    assert.throws(() => providers.applyManagedConfig(instance.id), (e: unknown) => e instanceof HttpError && e.status === 409);
    // 手动合并给坏 JSON 要被拦。
    assert.throws(
      () => providers.applyManagedConfig(instance.id, { drift_resolution: "manual_merge", merged_files: [{ relative_path: "settings.json", content: "{坏" }] }),
      /合法 JSON/,
    );
    const merged = providers.applyManagedConfig(instance.id, {
      drift_resolution: "manual_merge",
      merged_files: [{ relative_path: "settings.json", content: JSON.stringify({ model: "model-a", myUnknown: { keep: true } }, null, 2) }],
    });
    assert.equal(merged.state, "applied");
    assert.equal(providers.managedConfigPlan(instance.id).files[0]!.drift, "none");

    // 再漂一次，这回恢复受管：外部未知字段不该被「保留未知字段」带回来。
    writeFileSync(path, JSON.stringify({ model: "x", sneaky: 1 }, null, 2));
    providers.applyManagedConfig(instance.id, { drift_resolution: "restore_managed" });
    const restored = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    assert.equal(restored["sneaky"], undefined);
    assert.equal(restored["model"], "model-a");
    assert.ok(providers.configHistory(instance.id).some((v) => v.reason.includes("外部内容")));
  });

  it("以外部为准把模型同步回设置；共享供应商的 Base URL 不反推", () => {
    const { providers } = setup();
    const provider = anthropicProvider(providers);
    const a = providers.createInstance({ name: "甲", harness: "cc-haha", provider_id: provider.id });
    providers.createInstance({ name: "乙", harness: "cc-haha", provider_id: provider.id });
    const path = join(a.home_path!, "settings.json");
    const external = JSON.parse(readFileSync(path, "utf8")) as { env: Record<string, string> } & Record<string, unknown>;
    external["model"] = "model-b";
    external.env["ANTHROPIC_BASE_URL"] = "https://elsewhere.invalid";
    writeFileSync(path, JSON.stringify(external, null, 2));
    const result = providers.applyManagedConfig(a.id, { drift_resolution: "accept_external" });
    assert.equal(providers.getInstance(a.id).defaults.model, "model-b");
    assert.equal(providers.getProvider(provider.id).base_url, "https://api.example.invalid/v1");
    assert.match(result.notes.join(""), /别的实例在用它/);
  });

  it("变更中途注入失败：文件和数据库都回到变更前", () => {
    let armed = false;
    const { providers } = setup({
      fault: (phase) => {
        if (armed && phase === "provider-db") throw new Error("注入的失败");
      },
    });
    const provider = anthropicProvider(providers);
    const a = providers.createInstance({ name: "甲", harness: "cc-haha", provider_id: provider.id });
    const b = providers.createInstance({ name: "乙", harness: "claude-code", provider_id: provider.id });
    const before = [a, b].map((i) => readFileSync(join(i.home_path!, "settings.json"), "utf8"));
    armed = true;
    assert.throws(() => providers.patchProvider(provider.id, { base_url: "https://new.invalid/v1" }), /已经回滚/);
    armed = false;
    assert.equal(providers.getProvider(provider.id).base_url, "https://api.example.invalid/v1");
    assert.deepEqual([a, b].map((i) => readFileSync(join(i.home_path!, "settings.json"), "utf8")), before);
    // 基线也没动，所以不该报漂移。
    assert.equal(providers.managedConfigPlan(a.id).files[0]!.drift, "none");
  });

  it("配置历史可回滚，历史里只有遮盖版", () => {
    const { providers } = setup();
    const provider = anthropicProvider(providers);
    const instance = providers.createInstance({ name: "cc", harness: "cc-haha", provider_id: provider.id });
    providers.patchProvider(provider.id, { default_model: "model-b" });
    const path = join(instance.home_path!, "settings.json");
    assert.match(readFileSync(path, "utf8"), /model-b/);
    const rolled = providers.rollbackConfig(instance.id);
    assert.match(readFileSync(path, "utf8"), /model-a/);
    assert.ok(rolled.version >= 3);
    assert.equal(JSON.stringify(providers.configHistory(instance.id)).includes(FAKE_KEY), false);
  });

  it("没验过的原生形态明说，不生成假配置", () => {
    const { providers } = setup();
    const provider = providers.createProvider({ name: "官方端点", protocol: "openai_compat", api_key: FAKE_KEY });
    const codex = providers.createInstance({ name: "codex", harness: "codex", provider_id: provider.id });
    const plan = providers.managedConfigPlan(codex.id);
    assert.equal(plan.state, "no_managed_config");
    assert.match(plan.reason ?? "", /config\.toml/);

    const hermesProvider = providers.createProvider({ name: "h", protocol: "openai_compat", base_url: "https://x.invalid/v1", api_key: FAKE_KEY });
    const hermes = providers.createInstance({ name: "hermes", harness: "hermes", provider_id: hermesProvider.id });
    // 第六阶段：providers.<id> + key_env 真跑通，实例有自己的目录。
    assert.notEqual(providers.managedConfigPlan(hermes.id).state, "blocked");
    assert.ok(hermes.home_path, "Hermes 实例隔离配置和会话，依赖共享安装目录");
    const hermesYaml = readFileSync(join(hermes.home_path!, "config.yaml"), "utf8");
    assert.match(hermesYaml, /key_env: "NEXUSCORE_HERMES_API_KEY"/);
    assert.equal(hermesYaml.includes(FAKE_KEY), false);
  });
});

describe("影响预览、订阅账号与额度池", () => {
  it("改一个被两个团队引用的实例，预览列出两个团队和排队任务", () => {
    const { store, providers } = setup();
    const provider = anthropicProvider(providers);
    const instance = providers.createInstance({ name: "主力", harness: "cc-haha", provider_id: provider.id });
    const now = new Date().toISOString();
    // 直接铺会话/团队/使命行：影响预览读的就是这些表，不必为了测试拉起整个团队服务。
    for (const [session, team] of [["s1", "t1"], ["s2", "t2"]] as const) {
      store.db.prepare(
        `INSERT INTO sessions (id, title, harness, harness_locked, status, adapter_protocol_version, created_at, updated_at, mission_id)
         VALUES (?, ?, 'cc-haha', 1, 'idle', 1, ?, ?, ?)`,
      ).run(session, `会话 ${session}`, now, now, session === "s1" ? "m1" : null);
      store.db.prepare(
        `INSERT INTO teams (id, name, parent_session_id, status, max_messages, created_at, updated_at)
         VALUES (?, ?, ?, 'running', 10, ?, ?)`,
      ).run(team, `团队 ${team}`, session, now, now);
      store.db.prepare(
        `INSERT INTO team_tasks (id, team_id, title, description, status, priority, depends_on_json, artifacts_json,
           max_attempts, attempt_count, created_at, updated_at)
         VALUES (?, ?, ?, '', 'ready', 1, '[]', '[]', 3, 0, ?, ?)`,
      ).run(`task-${team}`, team, `任务 ${team}`, now, now);
      providers.bindSession(session, instance.id);
    }
    store.db.prepare(
      `INSERT INTO missions (id, owner_id, title, status, current_version, contract_json, created_at, updated_at)
       VALUES ('m1', 'owner', '使命一', 'running', 1, '{}', ?, ?)`,
    ).run(now, now);

    const impact = providers.providerImpact(provider.id);
    assert.equal(impact.teams.length, 2);
    assert.equal(impact.missions.length, 1);
    assert.equal(impact.queued_tasks.length, 2);
    assert.equal(impact.sessions.length, 2);
    assert.ok(impact.sessions.every((s) => s.applies === "next_run"));
  });

  it("额度池供给：账号、实例并集、窗口和观测年龄", () => {
    const { providers } = setup();
    const pool = providers.createQuotaPool("ChatGPT 池", null);
    const account = providers.createSubscriptionAccount({
      name: "主账号", harness: "codex", plan: "Plus", quota_pool_id: pool.id,
      windows: [
        { kind: "five_hours", custom_minutes: null, unit: "percent", limit: 100, observed_used: 40, observed_at: new Date(Date.now() - 600_000).toISOString(), resets_at: null, source: "user_entered", note: null },
        { kind: "week", custom_minutes: null, unit: "percent", limit: null, observed_used: null, observed_at: null, resets_at: null, source: "unknown", note: "官方没给" },
      ],
    });
    // 一家第二个账户终于放得下了（CFG-11），每实例自己的 home。
    const second = providers.createSubscriptionAccount({ name: "小号", harness: "codex", quota_pool_id: pool.id });
    const a = providers.createInstance({ name: "codex 主", harness: "codex", provider_id: "official:codex", subscription_account_id: account.id });
    const b = providers.createInstance({ name: "codex 小", harness: "codex", provider_id: "official:codex", subscription_account_id: second.id });
    const c = providers.createInstance({ name: "codex 直挂池", harness: "codex", provider_id: "official:codex", quota_pool_id: pool.id });
    assert.notEqual(a.home_path, b.home_path);

    const supply = providers.quotaPoolSupply(pool.id);
    assert.deepEqual(new Set(supply.instance_ids), new Set([a.id, b.id, c.id]));
    assert.equal(supply.windows.length, 2);
    assert.ok((supply.windows[0]!.observed_age_seconds ?? 0) >= 590);
    assert.equal(supply.windows[1]!.observed_age_seconds, null);
    assert.equal(providers.quotaPoolForInstance(a.id), pool.id);
    assert.throws(() => providers.createSubscriptionAccount({ name: "x", harness: "dsh" }), /没有官方订阅/);
  });
});

describe("环境白名单与临时文件", () => {
  it("服务端的令牌、别家的 Key、代理、D-Bus 都不进子进程", () => {
    const env = assembleChildEnv({
      base: {
        PATH: "/usr/bin", HOME: "/home/x", LANG: "zh_CN.UTF-8", LC_ALL: "C",
        NEXUSCORE_AUTH_TOKEN: "server-token", OPENAI_API_KEY: "sk-other", HTTPS_PROXY: "http://proxy:7890",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", SSH_AUTH_SOCK: "/tmp/agent",
        NODE_OPTIONS: "--require evil", AWS_SECRET_ACCESS_KEY: "aws",
      },
      declared: { MY_FLAG: "1", SNEAKY_TOKEN: "no" },
      injected: { ANTHROPIC_API_KEY: FAKE_KEY, CLAUDE_CONFIG_DIR: "/managed" },
    });
    assert.equal(env["PATH"], "/usr/bin");
    assert.equal(env["MY_FLAG"], "1");
    assert.equal(env["ANTHROPIC_API_KEY"], FAKE_KEY);
    for (const key of ["NEXUSCORE_AUTH_TOKEN", "OPENAI_API_KEY", "HTTPS_PROXY", "DBUS_SESSION_BUS_ADDRESS", "SSH_AUTH_SOCK", "NODE_OPTIONS", "AWS_SECRET_ACCESS_KEY", "SNEAKY_TOKEN"]) {
      assert.equal(env[key], undefined, key);
    }
    assert.equal(declaredEnvProblem("SSH_AUTH_SOCK"), null, "显式声明是用户的决定");
  });

  it("Windows 的 Path 拼写规范化成 PATH，不留两份", () => {
    const env = assembleChildEnv({ base: { Path: "C:\\Windows", systemroot: "C:\\Windows" } });
    assert.equal(env["PATH"], "C:\\Windows");
    assert.equal(env["Path"], undefined);
    assert.equal(env["SystemRoot"], "C:\\Windows");
  });

  it("BUG-A4-2：0600 写，删不掉留告警进队列，下次重试删掉", () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-a4-tmp-"));
    const file = writeRestrictedTemp(dir, "settings.json", `{"k":"${FAKE_KEY}"}`);
    // Windows 的 NTFS 不实现 POSIX 模式位，stat 恒回 0666，0600 在那儿验不了；那边的访问控制归 ACL，这条断言只在 POSIX 上有意义。
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    const warnings: string[] = [];
    const busy = () => {
      const error = new Error("busy") as NodeJS.ErrnoException;
      error.code = "EBUSY";
      throw error;
    };
    assert.equal(removeTempFile(dir, file, "settings", { rm: busy, warn: (m) => warnings.push(m) }), false);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]!.includes(FAKE_KEY), false, "告警不许带内容");
    assert.equal(readCleanupQueue(dir).length, 1);
    assert.equal(JSON.stringify(readCleanupQueue(dir)).includes(FAKE_KEY), false);
    assert.equal(retryQueuedCleanups(dir), 0);
    assert.equal(existsSync(file), false);
  });

  it("BUG-A4-1：注释、空值、别的段落的 apiKey 都不算登录", () => {
    assert.equal(yamlHasProviderApiKey("# apiKey: sk-fake\nmodel: x\n"), false);
    assert.equal(yamlHasProviderApiKey("apiKey: sk-fake-top\n"), false);
    assert.equal(yamlHasProviderApiKey("provider:\n  minimax:\n    options:\n      apiKey:\n"), false);
    assert.equal(yamlHasProviderApiKey('provider:\n  minimax:\n    options:\n      apiKey: ""\n'), false);
    assert.equal(yamlHasProviderApiKey("provider:\n  minimax:\n    options:\n      apiKey: null\n"), false);
    assert.equal(yamlHasProviderApiKey("other:\n  options:\n    apiKey: sk-fake\n"), false);
    assert.equal(yamlHasProviderApiKey("provider:\n  minimax:\n    # apiKey: sk-fake\n    name: x\n"), false);
    assert.equal(yamlHasProviderApiKey("provider:\n  minimax:\n    options:\n      apiKey: old-shape\n"), false, "A4 猜的旧形状真 mcode 不认");
    assert.equal(yamlHasProviderApiKey("custom_provider:\n  minimax:\n    options:\n      apiKey: real-shape\n"), true);
    assert.equal(yamlHasProviderApiKey("minimax_api:\n  apiKey: real-shape\n"), true);
  });
});

describe("模型目录显式拉取", () => {
  it("本机假上游：钥匙只进请求头，手填条目不被覆盖", async () => {
    const { createServer } = await import("node:http");
    let seenAuth = "";
    const server = createServer((req, res) => {
      seenAuth = req.headers.authorization ?? "";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "M3.1-flash" }, { id: "other-1", display_name: "Other" }] }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const { providers } = setup();
      const provider = providers.createProvider({
        name: "平台", protocol: "openai_compat", base_url: `http://127.0.0.1:${port}/v1`, api_key: FAKE_KEY,
        models: [{ id: "M3.1-flash", label: "我手填的", source: "user_entered", context_tokens: 512000, max_output_tokens: null, multimodal: null, efforts: [] }],
      });
      const result = await providers.fetchProviderModels(provider.id);
      assert.equal(seenAuth, `Bearer ${FAKE_KEY}`);
      assert.equal(result.fetched, 2);
      assert.equal(result.provider.models.find((m) => m.id === "M3.1-flash")!.label, "我手填的");
      assert.equal(result.provider.models.find((m) => m.id === "other-1")!.context_tokens, null);
      assert.ok(result.provider.models_fetched_at !== null);
    } finally {
      server.close();
    }
  });
});

describe("外部目录与共享 home", () => {
  it("外部原生目录建实例不自动写，显式应用要三选一", async () => {
    const { dir, providers } = setup();
    const { mkdirSync } = await import("node:fs");
    const external = join(dir, "my-claude");
    mkdirSync(external, { recursive: true });
    const original = JSON.stringify({ model: "我自己的", mySetting: 1 }, null, 2);
    writeFileSync(join(external, "settings.json"), original);
    const provider = anthropicProvider(providers);
    const instance = providers.createInstance({
      name: "外部", harness: "cc-haha", provider_id: provider.id, home: { mode: "external", path: external },
    });
    assert.equal(readFileSync(join(external, "settings.json"), "utf8"), original, "建实例不许碰用户的目录");
    assert.throws(() => providers.applyManagedConfig(instance.id), /三选一/);
    const applied = providers.applyManagedConfig(instance.id, { drift_resolution: "accept_external" });
    assert.equal(applied.state, "applied");
    assert.equal(providers.getInstance(instance.id).defaults.model, "我自己的");
  });

  it("共享 home 的客人绝不覆盖主人的配置", () => {
    const { providers } = setup();
    const one = anthropicProvider(providers, "甲站");
    const two = providers.createProvider({ name: "乙站", protocol: "anthropic_compat", base_url: "https://b.invalid/v1", api_key: FAKE_KEY, default_model: "model-b" });
    const owner = providers.createInstance({ name: "主人", harness: "cc-haha", provider_id: one.id });
    const before = readFileSync(join(owner.home_path!, "settings.json"), "utf8");
    const guest = providers.createInstance({
      name: "客人", harness: "cc-haha", provider_id: two.id, home: { mode: "shared_with", instance_id: owner.id },
    });
    assert.equal(readFileSync(join(owner.home_path!, "settings.json"), "utf8"), before);
    assert.equal(providers.applyManagedConfig(guest.id).state, "shared_home");
    // 改客人的供应商也不能把主人的文件改掉。
    providers.patchProvider(two.id, { base_url: "https://b2.invalid/v1" });
    assert.equal(readFileSync(join(owner.home_path!, "settings.json"), "utf8"), before);
  });
});
