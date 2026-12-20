import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { classifyAuthFailure } from "../src/auth/classify.js";
import { AuthService } from "../src/auth/service.js";
import { CredentialService } from "../src/credentials/service.js";
import { Store } from "../src/db.js";
import { ProviderService } from "../src/providers/service.js";

/**
 * A6 不花钱部分。分类回归直接读 A2 的真实探针样本；
 * 登录机制用替身 CLI（真子进程、真状态机），不冒充真账号登录——
 * 七家的真账号流程全是 pending_real_call，解锁条件是青柠的账号。
 */

const EVIDENCE = resolve(process.cwd(), "..", "..", "docs", "evidence", "a2-probes", "2026-12-20");

function sample(harness: string, name: string) {
  const raw = JSON.parse(readFileSync(join(EVIDENCE, harness, `${name}.json`), "utf8")) as any;
  return {
    harness: harness.startsWith("dsh") ? "dsh" : harness,
    exit_code: raw.exit?.code ?? null,
    stdout: raw.stdout?.text ?? "",
    stderr: raw.stderr?.text ?? "",
  };
}

describe("认证失败分类（A2 真实样本回归）", () => {
  it("没登录的各家形态", () => {
    for (const [harness, name] of [
      ["mcode", "no-credentials"],
      ["claude-code", "no-credentials"],
      ["antigravity", "models-no-credentials"],
      ["codex", "login-status"],
      ["dsh-0.1.7-rc.2", "no-credentials"],
    ] as const) {
      const verdict = classifyAuthFailure(sample(harness, name));
      assert.equal(verdict.class, "not_logged_in", `${harness}/${name}`);
      assert.equal(verdict.evidence, "probed");
      assert.equal(verdict.circuit_break, true);
      assert.equal(verdict.retryable, false);
    }
  });

  it("401 是凭据被拒，不是没登录，也别自动重试", () => {
    for (const [harness, name] of [
      ["claude-code", "fake-key-mock-401"],
      ["cc-haha", "fake-key-mock-401"],
    ] as const) {
      const verdict = classifyAuthFailure(sample(harness, name));
      assert.equal(verdict.class, "auth_rejected", harness);
      assert.equal(verdict.retryable, false);
    }
  });

  it("封禁/额度/限流判据先行，等级老实标待真实调用", () => {
    const banned = classifyAuthFailure({ harness: "antigravity", exit_code: 1, stdout: "", stderr: "HTTP 403 account suspended" });
    assert.equal(banned.class, "banned");
    assert.equal(banned.evidence, "pending_real_call");
    assert.equal(classifyAuthFailure({ harness: "x", exit_code: 1, stdout: "", stderr: "HTTP 429 quota exhausted" }).class, "quota_exhausted");
    const limited = classifyAuthFailure({ harness: "x", exit_code: 1, stdout: "", stderr: "HTTP 429 slow down" });
    assert.equal(limited.class, "rate_limited");
    assert.equal(limited.retryable, true);
    assert.equal(classifyAuthFailure({ harness: "x", exit_code: 1, stdout: "", stderr: "token expired" }).class, "auth_expired");
  });
});

function setup(scriptBody: string) {
  const dir = mkdtempSync(join(tmpdir(), "nxc-a6-"));
  const store = new Store(dir);
  const credentials = new CredentialService(store, dir, { backend: "passphrase_vault", env: {} });
  credentials.initialize("passphrase-123");
  const providers = new ProviderService(store, dir, credentials);
  const script = join(dir, "fake-official.cjs");
  writeFileSync(script, scriptBody);
  const auth = new AuthService(store, providers, {
    env: { PATH: "/usr/bin", HOME: dir, NEXUSCORE_AUTH_TOKEN: "server-secret" },
    commandResolver: (_harness, argv) => ({ command: process.execPath, args: [script, ...argv] }),
  });
  return { dir, store, providers, auth };
}

async function untilTerminal(auth: AuthService, id: string) {
  // 等的是真子进程退出加管道排空，期限按「挂死才算失败」给，别按
  // 「快机器上该多快」给：Windows runner 并发加 Defender 扫 node.exe，
  // 拉起一个进程几秒不稀奇，5 秒的期限只会把慢误报成红。
  const deadline = Date.now() + 60000;
  for (;;) {
    const attempt = auth.getAttempt(id);
    if (["succeeded", "failed", "cancelled", "timed_out", "blocked"].includes(attempt.state)) return attempt;
    if (Date.now() > deadline) throw new Error("登录尝试没到终态");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("登录状态机与官方命令拉起（替身 CLI）", () => {
  it("拉起→链接和设备码→复探成功；env 是受管的，存档遮盖 OAuth 参数", async () => {
    const { providers, auth } = setup(`
const fs = require("fs"); const path = require("path");
console.log("Open https://auth.example.invalid/oauth?state=SECRETSTATE&code_challenge=abc to sign in");
console.log("code: ABCD-1234");
console.log("leaked=" + (process.env.NEXUSCORE_AUTH_TOKEN ?? "no"));
fs.writeFileSync(path.join(process.env.CODEX_HOME, "auth.json"), JSON.stringify({fake:true}));
`);
    const instance = providers.createInstance({ name: "codex", harness: "codex", provider_id: "official:codex" });
    assert.equal((await auth.probe(instance.id, false)).state, "not_logged_in");
    const started = auth.startLogin(instance.id, "codex_official_login");
    assert.equal(started.state, "awaiting_user");
    assert.match(started.manual_command ?? "", /CODEX_HOME=/);
    const done = await untilTerminal(auth, started.id);
    assert.equal(done.state, "succeeded", JSON.stringify(done));
    assert.match(done.output_tail, /leaked=no/);
    assert.equal(done.output_tail.includes("SECRETSTATE"), false, "存档不留 OAuth state");
    assert.deepEqual(done.urls, [], "短命链接结束就清");
    assert.equal((await auth.probe(instance.id, false)).state, "logged_in");
  });

  it("刷屏后立刻退出：收尾输出不丢，短命链接不回填", async () => {
    // 回归：收口以前挂在 exit 上，管道里没递到的数据要么丢、要么在
    // 终态之后把刚清掉的 OAuth 链接写回去。刷 256KB 再立刻退出，
    // 让「进程没了、数据还在路上」这个窗口尽量大。
    const { providers, auth } = setup(`
const fs = require("fs"); const path = require("path");
process.stdout.write("x".repeat(262144) + String.fromCharCode(10) + "FINAL-MARKER https://auth.example.invalid/oauth?state=SECRETSTATE2" + String.fromCharCode(10));
fs.writeFileSync(path.join(process.env.CODEX_HOME, "auth.json"), JSON.stringify({fake:true}));
`);
    const instance = providers.createInstance({ name: "codex", harness: "codex", provider_id: "official:codex" });
    const done = await untilTerminal(auth, auth.startLogin(instance.id, "codex_official_login").id);
    assert.equal(done.state, "succeeded", JSON.stringify(done));
    assert.match(done.output_tail, /FINAL-MARKER/, "最后一截输出不许丢");
    assert.equal(done.output_tail.includes("SECRETSTATE2"), false);
    assert.deepEqual(done.urls, [], "终态之后链接不许回来");
    assert.deepEqual(done.device_codes, []);
  });

  it("官方流程退出 0 但没登录态，不算成功", async () => {
    const { providers, auth } = setup(`console.log("cancelled in browser");`);
    const instance = providers.createInstance({ name: "codex", harness: "codex", provider_id: "official:codex" });
    const done = await untilTerminal(auth, auth.startLogin(instance.id, "codex_official_login").id);
    assert.equal(done.state, "failed");
    assert.match(done.hint ?? "", /没看到登录态/);
  });

  it("取消后状态干净，可重新开始；没验过的入口是 blocked 不是 failed", async () => {
    const { providers, auth } = setup(`setTimeout(() => {}, 60000);`);
    const instance = providers.createInstance({ name: "codex", harness: "codex", provider_id: "official:codex" });
    const started = auth.startLogin(instance.id, "codex_official_login");
    assert.equal(auth.cancelLogin(started.id).state, "cancelled");
    const again = auth.startLogin(instance.id, "codex_official_login");
    assert.notEqual(again.id, started.id);
    auth.cancelLogin(again.id);

    const cc = providers.createInstance({ name: "cc", harness: "cc-haha", provider_id: "official:cc-haha" });
    const blocked = auth.startLogin(cc.id, "cc_haha_subscription");
    assert.equal(blocked.state, "blocked");
    assert.match(blocked.hint ?? "", /解锁条件/);
  });

  it("工具不在 PATH 上是 blocked；AG 探测不编状态", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-a6-none-"));
    const store = new Store(dir);
    const credentials = new CredentialService(store, dir, { backend: "passphrase_vault", env: {} });
    credentials.initialize("passphrase-123");
    const providers = new ProviderService(store, dir, credentials);
    const auth = new AuthService(store, providers, { env: { PATH: "/nonexistent", HOME: dir } });
    const codex = providers.createInstance({ name: "codex", harness: "codex", provider_id: "official:codex" });
    assert.equal(auth.startLogin(codex.id, "codex_official_login").state, "blocked");
    const ag = providers.createInstance({ name: "ag", harness: "antigravity", provider_id: "official:antigravity" });
    assert.equal((await auth.probe(ag.id)).state, "unknown");
  });
});

describe("已有原生配置导入", () => {
  it("预览不读内容，逐项确认，冲突默认跳过，计划一次性", async () => {
    const { dir, providers, auth } = setup(`process.exit(0);`);
    const instance = providers.createInstance({ name: "codex", harness: "codex", provider_id: "official:codex" });
    const source = join(dir, "real-codex");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "auth.json"), JSON.stringify({ refresh: "FAKE-REFRESH-TOKEN" }));
    writeFileSync(join(source, "config.toml"), "model = 'x'\n");
    writeFileSync(join(source, "history.jsonl"), "不该被列出来\n");
    writeFileSync(join(instance.home_path!, "config.toml"), "已有的\n");

    const plan = auth.planImport(instance.id, source);
    assert.deepEqual(plan.files.map((f) => f.relative_path).sort(), ["auth.json", "config.toml"]);
    assert.equal(JSON.stringify(plan).includes("FAKE-REFRESH-TOKEN"), false);
    assert.equal(plan.files.find((f) => f.relative_path === "auth.json")!.contains_oauth_refresh, true);
    assert.match(plan.warnings.join(""), /不会进备份/);

    assert.rejects(() => auth.confirmImport(plan.id, ["history.jsonl"]), /不在这份预览里/);
    const result = await auth.confirmImport(plan.id, ["auth.json", "config.toml"]);
    assert.deepEqual(result.imported, ["auth.json"]);
    assert.deepEqual(result.skipped, ["config.toml"], "冲突默认不覆盖");
    // Windows 的 NTFS 不实现 POSIX 模式位，stat 恒回 0666，0600 在那儿验不了；那边的访问控制归 ACL，这条断言只在 POSIX 上有意义。
    if (process.platform !== "win32") assert.equal(statSync(join(instance.home_path!, "auth.json")).mode & 0o777, 0o600);
    assert.equal(result.probe.state, "logged_in");
    assert.equal(readFileSync(join(source, "auth.json"), "utf8").includes("FAKE"), true, "原目录不动");
    await assert.rejects(() => auth.confirmImport(plan.id, []), /已经用过了/);
    assert.equal(existsSync(join(instance.home_path!, "history.jsonl")), false);
  });
});
