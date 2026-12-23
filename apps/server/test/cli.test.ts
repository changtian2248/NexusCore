/**
 * CLI 产品面：真子进程、真服务端、临时数据目录。
 *
 * 这条测试就是命令手册的证据。手册里写的每条命令都在这里真跑过，
 * 没跑通的（要真实账号、要联网装包、要已完成的梦才能回滚之类）
 * 在 docs/CLI_COVERAGE.md 里标了等级，手册不写。
 *
 * 证据口径说清：执行器用的是 mock（离线模拟，账本里单独算 simulated），
 * 供应商上游是本机起的一个小 HTTP 服务，审批那条用的是脚本化适配器。
 * 它验的是 CLI 到服务端的完整接线、退出码、双语帮助和自拉起，
 * 不冒充任何一家真实执行器的端到端。
 *
 * 顺序有依赖（先建供应商才有实例，先建团队才有任务），所以主线是一条
 * 长剧本而不是一堆互不相干的小用例。每一步都断言退出码，红在哪一步
 * 报错里写着命令名。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ADAPTER_PROTOCOL_VERSION, type AdapterEvent, type AdapterRunInput, type HarnessAdapter } from "@nexuscore/contracts";
import { MockAdapter } from "../src/adapters/mock.js";
import { COMMANDS } from "../src/cli/main.js";
import { exitCodeForStatus, EXIT } from "../src/cli/client.js";
import { resolveLocale } from "../src/cli/i18n.js";
import { api, boot, sessionOf, type TestApp } from "./support.js";
import { Store } from "../src/db.js";
import { takeDatabaseSnapshot } from "../src/db-guard.js";

// dist-test/test/cli.test.js → dist-test/src/cli/main.js。构建产物里同样是
// 这个相对关系（dist/cli/main.js 旁边就是 dist/main.js），CLI 靠它找服务端。
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli", "main.js");

/* eslint-disable @typescript-eslint/no-explicit-any -- CLI 的 JSON 是服务端契约，这里只取几个字段 */
type Json = any;

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: Json;
}

function makeRunner(dir: string, extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NEXUSCORE_DATA_DIR: dir,
    NEXUSCORE_CREDENTIAL_BACKEND: "passphrase_vault",
    LANG: "zh_CN.UTF-8",
    RELAY_KEY: "sk-test-relay-1234",
    VAULT_PW: "correct horse battery",
    ...extraEnv,
  };
  delete env["NEXUSCORE_PORT"];
  delete env["NEXUSCORE_AUTH_TOKEN"];
  delete env["NEXUSCORE_LANG"];
  // macOS runner 可能预设 LC_ALL/LC_MESSAGES，在 POSIX locale 优先级里高于 LANG，
  // 不清掉的话上面显式注入的 LANG=zh_CN.UTF-8 会被盖成英文。
  delete env["LC_ALL"];
  delete env["LC_MESSAGES"];
  delete env["LANGUAGE"];
  const run = async (
    label: string,
    args: string[],
    opts: { expect?: number; input?: string; env?: Record<string, string> } = {},
  ): Promise<CliResult> => {
    const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const child = spawn(process.execPath, [CLI, ...args], { env: { ...env, ...(opts.env ?? {}) }, cwd: dir });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
      child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
      child.stdin.end(opts.input);
      const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
      child.on("close", (status) => { clearTimeout(timer); done({ status, stdout, stderr }); });
    });
    assert.equal(
      result.status,
      opts.expect ?? 0,
      `${label}: nexuscore ${args.join(" ")}\nstdout: ${result.stdout.slice(0, 800)}\nstderr: ${result.stderr.slice(0, 800)}`,
    );
    let json: Json = null;
    try { json = JSON.parse(result.stdout); } catch { /* 人看的输出 */ }
    return { ...result, json };
  };
  const J = (label: string, args: string[], opts?: { expect?: number; input?: string }) =>
    run(label, [...args, "--json"], opts);
  return { run, J };
}

describe("CLI 命令表本身", () => {
  it("命令不重名，每条都有中英摘要和例子", () => {
    const names = COMMANDS.map((c) => c.path.join(" "));
    assert.equal(new Set(names).size, names.length, "有重名命令");
    assert.ok(COMMANDS.length >= 170, `命令只有 ${COMMANDS.length} 条`);
    for (const command of COMMANDS) {
      const name = command.path.join(" ");
      assert.ok(command.summary.zh.length >= 2 && command.summary.en.length > 2, `${name} 缺双语摘要`);
      assert.notEqual(command.summary.zh, command.summary.en, `${name} 的英文是抄中文的`);
      assert.ok(command.example?.startsWith("nexuscore "), `${name} 缺例子`);
      assert.ok(command.route || command.handler, `${name} 既没路由也没处理函数`);
      for (const option of command.options ?? []) {
        assert.ok(option.help.zh && option.help.en, `${name} --${option.name} 缺双语说明`);
      }
    }
  });

  it("退出码分语义，语言跟随系统", () => {
    assert.equal(exitCodeForStatus(401), EXIT.auth);
    assert.equal(exitCodeForStatus(403), EXIT.auth);
    assert.equal(exitCodeForStatus(404), EXIT.notFound);
    assert.equal(exitCodeForStatus(409), EXIT.conflict);
    assert.equal(exitCodeForStatus(400), EXIT.validation);
    assert.equal(exitCodeForStatus(500), EXIT.failure);
    assert.equal(resolveLocale(undefined, { LANG: "zh_CN.UTF-8" }), "zh-CN");
    assert.equal(resolveLocale(undefined, { LANG: "en_US.UTF-8" }), "en");
    assert.equal(resolveLocale(undefined, { LANG: "ja_JP.UTF-8" }), "en", "第三种语言不猜，回英文");
    assert.equal(resolveLocale("en", { LANG: "zh_CN.UTF-8" }), "en", "--lang 盖过系统");
    assert.equal(resolveLocale(undefined, { NEXUSCORE_LANG: "zh", LANG: "en_US" }), "zh-CN");
  });
});

describe("CLI 全剧本（干净数据目录，服务端由 CLI 自己拉起）", () => {
  let upstream: Server;
  let dataDir = "";
  after(() => {
    // 剧本中途断言红了也要收场。CLI 拉起的服务端是分离进程，没人收
    // 它就一直活着：占着数据目录的单实例锁和 SQLite 文件（Windows 上
    // 后面的测试连临时目录都删不动），还握着到上游的 keep-alive 连接，
    // upstream.close() 于是永远等不到回调。只杀 server.json 里记的
    // 那个 pid，不碰别的进程。
    try {
      const runtime = JSON.parse(readFileSync(join(dataDir, "runtime", "server.json"), "utf8")) as { pid?: number };
      if (typeof runtime.pid === "number" && runtime.pid > 0) {
        if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(runtime.pid), "/T", "/F"], { windowsHide: true });
        else process.kill(runtime.pid, "SIGKILL");
      }
    } catch { /* 服务端已经停干净了 */ }
    upstream?.closeAllConnections();
    upstream?.close();
  });

  it("从没有服务端跑到停服务端，核心命令全过", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-cli-test-"));
    dataDir = dir;
    const { run, J } = makeRunner(dir);
    // 本机上游：拉模型目录是真 HTTP 请求，只是上游不是真供应商。
    upstream = createServer((req, res) => {
      if ((req.url ?? "").endsWith("/models")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ id: "model-a", display_name: "Model A" }, { id: "model-b" }] }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const address = upstream.address();
    assert.ok(address !== null && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}/v1`;

    await J("version", ["version"]);
    assert.match((await run("help-zh", ["--help"])).stdout, /桌面 UI 只是壳/);
    assert.match((await run("help-en", ["--lang", "en", "session", "send", "--help"])).stdout, /Wait for the turn/);
    await run("help-group", ["team", "--help"]);
    await J("commands", ["commands"]);
    await run("unknown", ["sesion", "list"], { expect: 2 });
    await run("server status down", ["server", "status"], { expect: 5 });
    await run("no-start", ["health", "--no-start"], { expect: 5 });
    assert.equal((await J("health (autostart)", ["health"])).json.status, "ok");
    assert.ok(existsSync(join(dir, "runtime", "server.json")), "自拉起的服务端该写 runtime/server.json");
    await J("runtime", ["runtime"]);
    await J("doctor", ["doctor"]);
    await J("server status", ["server", "status"]);
    await J("harness list", ["harness", "list"]);
    await J("harness models", ["harness", "models", "mock"]);
    await J("harness model-catalog", ["harness", "model-catalog", "claude-code"]);
    await J("harness capabilities", ["harness", "capabilities", "claude-code"]);
    await J("harness permission-presets", ["harness", "permission-presets", "codex"]);
    await J("harness auth-methods", ["harness", "auth-methods", "claude-code"]);
    await J("harness model-support", ["harness", "model-support"]);
    await J("breaker list", ["breaker", "list"]);
    await J("breaker reset", ["breaker", "reset", "nothing-here"]);
    await J("vault status", ["vault", "status"]);
    await J("vault init", ["vault", "init", "--secret-env", "VAULT_PW"]);
    await J("vault lock", ["vault", "lock"]);
    await J("vault unlock", ["vault", "unlock", "--secret-env", "VAULT_PW"]);
    await J("provider support", ["provider", "support"]);
    const provider = (await J("provider create", ["provider", "create", "--name", "relay", "--protocol", "anthropic_compat", "--base-url", base, "--secret-env", "RELAY_KEY"])).json?.provider;
    await J("provider list", ["provider", "list"]);
    await J("provider show", ["provider", "show", provider.id]);
    await J("provider impact", ["provider", "impact", provider.id]);
    assert.equal((await J("provider models fetch", ["provider", "models", "fetch", provider.id])).json.fetched, 2);
    assert.equal(provider.credential.last4, "1234");
    assert.ok(!JSON.stringify(provider).includes("sk-test-relay"), "响应里不许有密钥明文");
    await J("provider update", ["provider", "update", provider.id, "--default-model", "model-a"]);
    const pool = (await J("quota-pool create", ["quota-pool", "create", "--name", "main"])).json?.pool;
    await J("quota-pool list", ["quota-pool", "list"]);
    await J("quota-pool show", ["quota-pool", "show", pool.id]);
    await J("quota-pool supply", ["quota-pool", "supply", pool.id]);
    const account = (await J("account create", ["account", "create", "--name", "cc", "--harness", "claude-code", "--plan", "max", "--quota-pool", pool.id])).json?.account;
    await J("account list", ["account", "list"]);
    await J("account update", ["account", "update", account.id, "--plan", "pro"]);
    const inst = (await J("instance create", ["instance", "create", "--name", "cc-relay", "--harness", "claude-code", "--provider", provider.id, "--model", "model-a", "--quota-pool", pool.id])).json?.instance;
    await J("instance list", ["instance", "list"]);
    await J("instance show", ["instance", "show", inst.id]);
    await J("instance impact", ["instance", "impact", inst.id]);
    await J("instance quota-pool", ["instance", "quota-pool", inst.id]);
    await J("instance capabilities", ["instance", "capabilities", inst.id]);
    await J("instance model-catalog", ["instance", "model-catalog", inst.id]);
    await J("instance effective-config", ["instance", "effective-config", inst.id]);
    await J("instance connection-test local", ["instance", "connection-test", inst.id, "--tier", "local"]);
    await J("instance connection-test auth", ["instance", "connection-test", inst.id, "--tier", "auth"]);
    await J("instance connection-test real unconfirmed", ["instance", "connection-test", inst.id, "--tier", "real_call"]);
    await J("instance native-assets", ["instance", "native-assets", inst.id]);
    await J("instance terminal-command", ["instance", "terminal-command", inst.id]);
    await J("instance auth-probe", ["instance", "auth-probe", inst.id]);
    await J("instance login-attempts", ["instance", "login-attempts", inst.id]);
    await J("instance managed-config", ["instance", "managed-config", inst.id]);
    await J("instance managed-config apply", ["instance", "managed-config", "apply", inst.id]);
    await J("instance managed-config history", ["instance", "managed-config", "history", inst.id]);
    await J("instance update", ["instance", "update", inst.id, "--model", "model-b"]);
    await J("instance managed-config rollback", ["instance", "managed-config", "rollback", inst.id, "--yes"]);
    await J("instance credential set", ["instance", "credential", "set", inst.id, "--secret-env", "RELAY_KEY"]);
    await J("instance credential clear", ["instance", "credential", "clear", inst.id, "--yes"]);
    writeFileSync(join(dir, "key.txt"), "sk-imported-9876");
    await J("instance credential import", ["instance", "credential", "import", inst.id, "--raw-file", join(dir, "key.txt")]);
    const clone = (await J("instance clone", ["instance", "clone", inst.id, "--name", "cc-2"])).json?.instance;
    await J("breaker failover-chain", ["breaker", "failover-chain", inst.id, "--approved", clone.id]);
    await J("settings defaults", ["settings", "defaults"]);
    await J("settings defaults-set", ["settings", "defaults-set", "--config-history-keep", "30", "--default-instance", inst.id]);
    await run("instance session 未安装明确拒绝", ["instance", "session", inst.id, "--title", "via instance", "--json"], { expect: 6 });


    // sessions
    const s = (await J("session create", ["session", "create", "--harness", "mock", "--title", "hello"])).json.session;
    await J("session list", ["session", "list"]);
    await J("session show", ["session", "show", s.id]);
    await J("session update", ["session", "update", s.id, "--title", "renamed"]);
    const sent = await J("session send --wait", ["session", "send", s.id, "--wait", "你好", "世界"]);
    assert.equal(sent.json.status, "succeeded");
    assert.match(sent.json.reply, /你好 世界/);
    assert.equal(sent.json.usage.source, "simulated", "mock 的用量不许挂官方");
    await J("session send no wait", ["session", "send", s.id, "again"]);
    await new Promise(r => setTimeout(r, 1200));
    await J("session events", ["session", "events", s.id, "--limit", "50"]);
    await J("events", ["events", "--limit", "10"]);
    await J("session tool-audit", ["session", "tool-audit", s.id]);
    await J("session instance", ["session", "instance", s.id]);
    await J("session memory settings", ["session", "memory", "settings", s.id]);
    await J("session memory binding", ["session", "memory", "binding", s.id]);
    await J("session memory injection", ["session", "memory", "injection", s.id]);
    const remembered = await J("session memory remember", ["session", "memory", "remember", s.id, "--title", "build cmd", "--content", "pnpm check"]);
    await J("session memory settings-set", ["session", "memory", "settings-set", s.id, "--mode", "read_only"]);
    await J("session memory settings-set back", ["session", "memory", "settings-set", s.id, "--mode", "default"]);
    await J("session credential-revoke", ["session", "credential-revoke", s.id]);
    await J("session deletion-preview", ["session", "deletion-preview", s.id]);
    await run("session show ghost", ["session", "show", "ghost"], { expect: 4 });
    await run("validation", ["session", "create", "--body", '{"harness":1}'], { expect: 7 });
    await run("usage missing", ["session", "create"], { expect: 2 });
    await run("secret in argv refused-ish", ["provider", "credential", "set", provider.id], { expect: 2 });

    // memory
    const scope = (await J("memory scope create", ["memory", "scope", "create", "--kind", "project", "--owner", "repo-x", "--name", "repo x"])).json?.scope;
    await J("memory scope list", ["memory", "scope", "list"]);
    const entry = (await J("memory entry add", ["memory", "entry", "add", scope.id, "--type", "project", "--title", "build", "--summary", "pnpm check", "--body-md", "pnpm check runs everything", "--tags", "build,ci"])).json;
    const eid = entry.entry?.id ?? entry.id; const rev = entry.entry?.revision ?? entry.revision ?? 1;
    await J("memory scope index", ["memory", "scope", "index", scope.id]);
    await J("memory entry show", ["memory", "entry", "show", scope.id, eid]);
    await J("memory search", ["memory", "search", "--scope", scope.id, "--query", "pnpm"]);
    await J("memory entry update", ["memory", "entry", "update", scope.id, eid, "--expected-revision", String(rev), "--summary", "pnpm check, all gates"]);
    await J("memory scope grant", ["memory", "scope", "grant", scope.id, "--principal-kind", "session", "--principal", s.id, "--can-read", "true"]);
    await J("memory scope grants", ["memory", "scope", "grants", scope.id]);
    await J("memory scope revoke", ["memory", "scope", "revoke", scope.id, "session", s.id]);
    const exported = await J("memory scope export", ["memory", "scope", "export", scope.id]);
    await J("memory rule-proposals", ["memory", "rule-proposals", scope.id]);
    await J("memory automation settings", ["memory", "automation", "settings"]);
    // C12-C16：回滚、手改视图、经济账、批量归档都在 CLI 上真跑一遍。
    await J("memory entry rollback", ["memory", "entry", "rollback", scope.id, eid, "--revision", "1", "--expected-revision", String(rev + 1)]);
    const viewFile = join(dir, "memory", "views", scope.id, "topics", `${eid}.md`);
    writeFileSync(viewFile, readFileSync(viewFile, "utf8").replace("pnpm check runs everything", "pnpm check runs everything, edited by hand"));
    const edits = (await J("memory view-edits", ["memory", "view-edits", scope.id])).json;
    assert.equal(edits.edits.length, 1);
    await J("memory view-edit-resolve", ["memory", "view-edit-resolve", scope.id, eid, "--action", "import", "--expected-revision", String(edits.edits[0].current_revision)]);
    await J("memory economy", ["memory", "economy"]);
    const spare = (await J("memory entry add spare", ["memory", "entry", "add", scope.id, "--type", "reference", "--title", "spare", "--body-md", "a spare entry that nobody ever reads in this scenario"])).json;
    await J("memory entry archive-batch", ["memory", "entry", "archive-batch", "--scope", scope.id, "--entries", `${spare.entry.id},ghost`, "--reason", "unused"]);
    await J("memory automation settings-set", ["memory", "automation", "settings-set", "--dream-enabled", "false", "--extract-min-chars", "6000", "--extract-raw-retention-hours", "0", "--extract-harness", "mock", "--dream-harness", "mock"]);
    await J("memory automation jobs", ["memory", "automation", "jobs"]);
    await J("memory dream list", ["memory", "dream", "list", scope.id]);
    await J("memory takeover", ["memory", "takeover"]);
    await J("memory takeover-set", ["memory", "takeover-set", "--default-mode", "compat"]);
    await J("memory takeover-rules", ["memory", "takeover-rules", "claude-code"]);
    await J("memory injection-manifest", ["memory", "injection-manifest"]);
    mkdirSync(join(dir, "legacy"), { recursive: true });
    writeFileSync(join(dir, "legacy", "MEMORY.md"), "# old\n- remember this\n");
    writeFileSync(join(dir, "legacy", "AGENTS.md"), "# rules\n\n所有提交必须先跑完整测试，禁止直接推 main，每次发布务必写变更记录。\n");
    const legacyScan = (await J("memory legacy-scan", ["memory", "legacy-scan", "--paths", join(dir, "legacy")])).json;
    const ruleBlock = legacyScan.candidates.find((c: Json) => c.kind === "rule");
    assert.ok(ruleBlock, JSON.stringify(legacyScan.candidates));
    writeFileSync(join(dir, "legacy.json"), JSON.stringify({ scope_id: scope.id, items: [{ source_path: ruleBlock.source_path, type: "project", title: ruleBlock.title, summary: "", body_md: ruleBlock.body_md, tags: [], kind: "rule" }] }));
    const legacyImport = (await J("memory legacy-import", ["memory", "legacy-import", "--body-file", join(dir, "legacy.json")])).json;
    assert.equal(legacyImport.rule_proposal_ids.length, 1);
    const scope2 = (await J("memory scope create 2", ["memory", "scope", "create", "--kind", "project", "--owner", "repo-y", "--name", "repo y"])).json?.scope;
    writeFileSync(join(dir, "import.json"), JSON.stringify({ target_scope_id: scope2.id, entries: [{ scope_id: scope2.id, type: "project", title: "imported", body_md: "from file" }] }));
    await J("memory import", ["memory", "import", "--body-file", join(dir, "import.json")]);
    await J("memory entry forget", ["memory", "entry", "forget", scope.id, eid, "--reason", "stale"]);

    // budget / approvals
    const ledger = (await J("budget ledger", ["budget", "ledger"])).json;
    assert.ok(ledger.total.simulated_tokens > 0);
    assert.equal(ledger.total.provider_tokens, 0);
    await J("budget receipts", ["budget", "receipts", "--limit", "10"]);
    await J("budget global-pool-set", ["budget", "global-pool-set", "--hard-limit-tokens", "5000000", "--period", "monthly", "--interactive-reserve-tokens", "100000"]);
    await J("approval list", ["approval", "list", "--status", "pending"]);

    // team
    const team = (await J("team create", ["team", "create", "--name", "squad", "--parent-session", s.id, "--lead-name", "lead", "--lead-harness", "mock", "--member", JSON.stringify({ name: "scout", harness_id: "mock" })])).json;
    const tid = team.team?.id ?? team.id;
    const detail = (await J("team show", ["team", "show", tid])).json;
    const lead = detail.members.find((m: Json) => m.role === "lead"); const scout = detail.members.find((m: Json) => m.name === "scout");
    await J("team list", ["team", "list"]);
    await J("team policy", ["team", "policy", tid]);
    await J("team policy-set", ["team", "policy-set", tid, "--strategy", "quality"]);
    await J("team budget", ["team", "budget", tid]);
    await J("team budget-set", ["team", "budget-set", tid, "--hard-cap-tokens", "1000000"]);
    await J("team reservations", ["team", "reservations", tid]);
    await J("team approvals", ["team", "approvals", tid]);
    await J("team update", ["team", "update", tid, "--max-messages", "500"]);
    // 第七阶段：以前任务是被旧默认预留（1000 万撞 100 万硬顶）挡住才
    // 没跑起来，改派才碰巧成功。现在真暂停团队，后面已有 team resume。
    await J("team pause", ["team", "pause", tid]);
    const task = (await J("team task create", ["team", "task", "create", tid, "--title", "fix parser", "--description", "make it parse", "--auto-dispatch", "false", "--assignee", scout.id])).json?.task;
    await J("team task list", ["team", "task", "list", tid]);
    await J("team task update", ["team", "task", "update", tid, task.id, "--priority", "10"]);
    await J("team task attempts", ["team", "task", "attempts", tid, task.id]);
    await J("team task isolations", ["team", "task", "isolations", tid, task.id]);
    // B6/B7 新端点：没项目目录的任务 diff/验收/交接都是诚实的空，不假装有隔离。
    const emptyDiff = await J("team task diff", ["team", "task", "diff", tid, task.id]);
    assert.deepEqual(emptyDiff.json.changed_files, []);
    await J("team task acceptance", ["team", "task", "acceptance", tid, task.id]);
    await J("team task handoffs", ["team", "task", "handoffs", tid, task.id]);
    await J("team acceptance-commands", ["team", "acceptance-commands", tid]);
    await J("team task handoff-update missing", ["team", "task", "handoff-update", tid, task.id, "no-such-handoff", "--archived", "true"], { expect: 4 });
    await J("dispatch recommend", ["dispatch", "recommend", "--team", tid, "--task", task.id]);
    await J("team task reassign", ["team", "task", "reassign", tid, task.id, "--member", scout.id]);
    const extra = (await J("team member add", ["team", "member", "add", tid, "--name", "extra", "--harness", "mock"])).json?.member;
    await J("team member update", ["team", "member", "update", tid, extra.id, "--model", "mock-think"]);
    await J("team member inbox", ["team", "member", "inbox", tid, scout.id]);
    await J("team member inbox-repair", ["team", "member", "inbox-repair", tid, scout.id]);
    await J("team member instance", ["team", "member", "instance", extra.id]);
    await J("team task cancel", ["team", "task", "cancel", tid, task.id]); // 恢复前取消：恢复后任务会真跑完，终态不许再取消
    await J("team resume", ["team", "resume", tid]);
    await J("team message", ["team", "message", tid, "--from", lead.id, "--kind", "dm", "--to", scout.id, "--body-text", "ping"]);
    await new Promise(r => setTimeout(r, 2500));
    await J("team events", ["team", "events", tid, "--limit", "50"]);
    await J("team member remove", ["team", "member", "remove", tid, extra.id, "--yes"]);
    await J("team complete", ["team", "complete", tid, "--summary", "done here", "--force"]);

    // mission
    const mission = (await J("mission create", ["mission", "create", "--title", "keep CI green", "--purpose", "stop silent breakage", "--objective", "both gates green"])).json;
    const mid = mission.mission?.id ?? mission.id;
    await J("mission list", ["mission", "list"]);
    const mdetail = (await J("mission show", ["mission", "show", mid])).json;
    await J("mission budget", ["mission", "budget", mid]);
    await J("mission budget-set", ["mission", "budget-set", mid, "--hard-limit-tokens", "2000000", "--period", "monthly"]);
    const inc = (await J("mission budget-increase", ["mission", "budget-increase", mid, "--amount-tokens", "500000", "--reason", "release week"])).json;
    await J("mission decisions", ["mission", "decisions", mid]);
    assert.ok(inc?.decision, "预算增额该产生待决决策"); await J("mission decision-respond", ["mission", "decision-respond", mid, inc.decision.id, "--response", "approve", "--approved-amount-tokens", "200000"]);
    await J("mission decision-create", ["mission", "decision-create", mid, "--kind", "other", "--title", "pick a name"]);
    await J("mission events", ["mission", "events", mid, "--limit", "50"]);
    await J("mission insights", ["mission", "insights", mid]);
    await J("mission fresh-eyes", ["mission", "fresh-eyes", mid]);
    const fe = await J("mission fresh-eyes-run", ["mission", "fresh-eyes-run", mid, "--harness", "mock"]);
    await J("mission start", ["mission", "start", mid]);
    await new Promise(r => setTimeout(r, 1500));
    await J("mission show started", ["mission", "show", mid]);
    await J("mission pause", ["mission", "pause", mid]);
    await J("mission resume", ["mission", "resume", mid]);
    await J("mission stop", ["mission", "stop", mid, "--yes", "--reason", "test done"]);

    // backup
    await J("backup presets", ["backup", "presets"]);
    const preset = (await J("backup preset-save", ["backup", "preset-save", "--name", "light", "--categories", "settings,memory"])).json?.preset;
    const bjob = await J("backup create --wait", ["backup", "create", "--preset", "standard", "--wait"]);
    assert.equal(bjob.json.job.status, "succeeded");
    const backups = (await J("backup list", ["backup", "list"])).json?.backups ?? [];
    const bid = backups[0]?.id;
    assert.ok(bid);
    {
      await J("backup show", ["backup", "show", bid]);
      await J("backup export", ["backup", "export", bid, "--out", join(dir, "out.zip")]);
      assert.ok(existsSync(join(dir, "out.zip")), "导出的备份文件该在");
      await J("backup restore-preview", ["backup", "restore-preview", bid]);
      await J("backup import", ["backup", "import", "--path", join(dir, "out.zip")]);
    }
    await J("backup jobs", ["backup", "jobs"]);
    assert.ok(bjob.json?.job?.id); await J("backup job", ["backup", "job", bjob.json.job.id]);
    assert.ok(preset?.id); await J("backup preset-delete", ["backup", "preset-delete", preset.id]);

    // install / profile / notification / proposal / ui-pack
    await J("install overview", ["install", "overview"]);
    await J("install jobs", ["install", "jobs"]);
    await J("install slots", ["install", "slots", "--harness", "claude-code"]);
    // A10/A11：诊断、复扫、手选路径。假 hermes 入口只验登记和探测接线，
    // 不冒充真装了 Hermes（真安装证据在 A10/A11 那份 evidence 里）。
    const diagnostics = await J("install diagnostics", ["install", "diagnostics"]);
    assert.ok(Array.isArray(diagnostics.json.checks) && diagnostics.json.checks.length >= 5);
    await J("install rescan", ["install", "rescan"]);
    const fakeHermes = join(dir, "fake-hermes");
    writeFileSync(fakeHermes, "#!/bin/sh\necho hermes\n");
    chmodSync(fakeHermes, 0o755);
    await J("install manual-path", ["install", "manual-path", "--harness", "hermes", "--path", fakeHermes]);
    await J("install slot-lock missing", ["install", "slot-lock", "claude-code", "no-such-slot", "--locked", "true"], { expect: 4 });
    await J("preference set", ["preference", "set", "theme", "--value", '"dark"']);
    const prefs = await J("preference list", ["preference", "list"]);
    assert.equal(prefs.json.preferences.theme, "dark");
    // 服务端双语接缝：CLI 盖 Accept-Language，英文终端拿到的诊断也是英文的。
    const english = await run("install diagnostics en", ["--lang", "en", "install", "diagnostics", "--json"]);
    assert.doesNotMatch(JSON.stringify(english.json.checks), /[\u4e00-\u9fff]/, "英文诊断里不该有汉字");
    await J("onboarding", ["onboarding"]);
    await J("onboarding dismiss", ["onboarding", "dismiss"]);
    const profile = (await J("profile create", ["profile", "create", "--harness", "mock", "--label", "mock profile", "--subjective", JSON.stringify({ ratings: { quality: 3, speed: 5, cost: 5 }, strengths: ["fast"], weaknesses: [], best_for: ["tests"], notes: "", flagship: false })])).json?.profile;
    await J("profile list", ["profile", "list"]);
    assert.ok(profile); { await J("profile update", ["profile", "update", profile.id, "--notes", "quick"]); await J("profile reset", ["profile", "reset", profile.id, "--yes"]); }
    await J("notification list", ["notification", "list"]);
    await J("notification read-all", ["notification", "read-all"]);
    const prop = (await J("proposal create", ["proposal", "create", "--layer", "workflow", "--title", "t", "--rationale", "r", "--proposal", '{"a":1}'])).json?.proposal;
    await J("proposal list", ["proposal", "list"]);
    assert.ok(prop); await J("proposal respond", ["proposal", "respond", prop.id, "--decision", "reject"]);
    const packDir = join(dir, "pack"); mkdirSync(packDir, { recursive: true });
    writeFileSync(join(packDir, "nexus-ui-pack.json"), JSON.stringify({ schema_version: 1, id: "com.example.cli", name: "CLI Pack", version: "1.0.0", entry: "index.html", ui_protocol: 1 }));
    writeFileSync(join(packDir, "index.html"), "<!doctype html><title>x</title>");
    const themes = (await J("theme list", ["theme", "list"])).json;
    assert.deepEqual(themes.packs.map((p: { id: string }) => p.id), ["nexus-theme-ember", "nexus-theme-plain", "nexus-theme-abyss"]);
    assert.equal((await J("theme current", ["theme", "current"])).json.active.id, "nexus-theme-ember");
    assert.equal((await J("theme set", ["theme", "set", "plain"])).json.active.id, "nexus-theme-plain");
    assert.match((await run("theme current en", ["--lang", "en", "theme", "current"])).stdout, /nexus-theme-plain/);
    await run("theme set invalid", ["theme", "set", "lime"], { expect: 2 });
    await J("ui-pack list", ["ui-pack", "list"]);
    await J("ui-pack import dir", ["ui-pack", "import", "--directory", packDir]);
    await J("ui-pack activate", ["ui-pack", "activate", "com.example.cli"]);
    await J("ui-pack active", ["ui-pack", "active"]);
    await J("ui-pack reload", ["ui-pack", "reload", "com.example.cli"]);
    await J("ui-pack delete", ["ui-pack", "delete", "com.example.cli", "--yes"]);
    // C4/C6/C5：能力确认和安全面真跑一遍（手册证据）。
    writeFileSync(join(packDir, "nexus-ui-pack.json"), JSON.stringify({ schema_version: 1, id: "com.example.cli2", name: "CLI Board", version: "1.0.0", entry: "index.html", ui_protocol: 1, capabilities: ["read-sessions", "storage"] }));
    const caps = await J("ui-pack capabilities", ["ui-pack", "capabilities"]);
    assert.ok(JSON.stringify(caps.json).includes("read-sessions"));
    await J("ui-pack import board", ["ui-pack", "import", "--directory", packDir]);
    await J("ui-pack confirm-capabilities", ["ui-pack", "confirm-capabilities", "com.example.cli2", "--capabilities", "read-sessions,storage"]);
    await J("security stop status", ["security", "stop", "status"]);
    await J("security running", ["security", "running"]);
    const engaged = await J("security stop engage", ["security", "stop", "engage", "--reason", "cli test", "--yes"]);
    assert.equal(engaged.json.state.engaged, true);
    await J("security stop release", ["security", "stop", "release"]);
    const audit = await J("security audit", ["security", "audit", "--limit", "50"]);
    assert.ok(JSON.stringify(audit.json).includes("emergency_stop"), "审计里有刚才那次紧急停止");
    await J("security secret-allowlist", ["security", "secret-allowlist"]);
    await J("security secret-allowlist-remove", ["security", "secret-allowlist-remove", "deadbeef"]);

    // ── second pass ──
    await J("session send slow", ["session", "send", s.id, "[slow] take your time"]);
    await J("session cancel running", ["session", "cancel", s.id]);
    await new Promise(r => setTimeout(r, 800));
    const ws1 = join(dir, "ws1"); const ws2 = join(dir, "ws2"); mkdirSync(ws1); mkdirSync(ws2);
    const wsSession = (await J("session create ws", ["session", "create", "--harness", "mock", "--workspace", ws1])).json.session;
    const binding = (await J("session memory binding ws", ["session", "memory", "binding", wsSession.id])).json.binding;
    const projScope = binding.scopes?.find((x: Json) => x.kind === "project")?.scope_id;
    assert.ok(projScope); await J("memory project-link ok", ["memory", "project-link", "--workspace", ws2, "--scope", projScope]);
    await J("session memory forget", ["session", "memory", "forget", s.id, "--scope", remembered.json.entry.scope_id, "--entry", remembered.json.entry.id, "--reason", "test"]);
    await J("memory takeover-verify zero", ["memory", "takeover-verify", "claude-code", "--kind", "zero_cost"]);
    // 把做梦的预算预留调到超过全局硬上限：worker 领到也只会把它回 pending
    // 排队（B3），取消就不是在跟 5 秒 tick 赛跑。机器忙时旧写法真红过。
    await J("memory automation settings-set reserve", ["memory", "automation", "settings-set", "--dream-reserve-tokens", "999999999"]);
    const dream = await J("memory dream request", ["memory", "dream", "request", scope2.id, "--reason", "cli test"]);
    const dreamId = dream.json?.dream_run?.id;
    assert.ok(dreamId); { await J("memory dream show", ["memory", "dream", "show", dreamId]); await J("memory dream cancel", ["memory", "dream", "cancel", dreamId]); await J("memory dream rollback", ["memory", "dream", "rollback", dreamId, "--yes"], { expect: 6 }); }
    const prov2 = (await J("provider create 2", ["provider", "create", "--name", "tmp", "--protocol", "local", "--auth-type", "none", "--base-url", base])).json?.provider;
    await J("provider credential set", ["provider", "credential", "set", prov2.id, "--secret-env", "RELAY_KEY"]);
    await J("provider credential clear", ["provider", "credential", "clear", prov2.id, "--yes"]);
    await J("provider credential import", ["provider", "credential", "import", prov2.id, "--raw-file", join(dir, "key.txt")]);
    await J("provider delete", ["provider", "delete", prov2.id, "--yes"]);
    // cc-haha 供应商导入：预览不带 Key，确认后 Key 进凭据库。
    writeFileSync(join(dir, "cc-providers.json"), JSON.stringify({ providers: [
      { id: "mm", name: "cc 导入的", protocol: "anthropic", baseUrl: base, apiKey: "cc-import-key-999", models: ["model-a"], defaultModel: "model-a" },
      { id: "grok", name: "Grok Official", type: "oauth", baseUrl: base },
    ] }));
    const ccPreview = await J("provider import cc-haha preview", ["provider", "import", "cc-haha", "preview", "--path", join(dir, "cc-providers.json")]);
    assert.equal(JSON.stringify(ccPreview.json).includes("cc-import-key-999"), false, "预览里不许有 Key");
    assert.equal(ccPreview.json.candidates.find((c: Json) => c.source_id === "mm").importable, true);
    const ccImported = await J("provider import cc-haha", ["provider", "import", "cc-haha", "--path", join(dir, "cc-providers.json"), "--source-ids", "mm,grok"]);
    assert.equal(ccImported.json.imported.length, 1);
    assert.equal(ccImported.json.imported[0].credential.set, true);
    assert.equal(ccImported.json.skipped.length, 1, "官方订阅要跳过并说明");
    const pool2 = (await J("quota-pool create 2", ["quota-pool", "create", "--name", "tmp"])).json?.pool;
    await J("quota-pool delete", ["quota-pool", "delete", pool2.id, "--yes"]);
    // team 2: lifecycle in safe order
    const t2 = (await J("team create 2", ["team", "create", "--name", "second", "--parent-session", s.id, "--lead-name", "lead", "--lead-harness", "mock", "--member", JSON.stringify({ name: "a", harness_id: "mock" })])).json;
    const tid2 = t2.team.id;
    const d2 = (await J("team show 2", ["team", "show", tid2])).json;
    const a = d2.members.find((m: Json) => m.name === "a");
    await J("team member pause ok", ["team", "member", "pause", tid2, a.id]);
    await J("team member resume ok", ["team", "member", "resume", tid2, a.id]);
    await J("team pause ok", ["team", "pause", tid2]);
    await J("team resume ok", ["team", "resume", tid2]);
    await J("team member instance bind", ["team", "member", "instance", "bind", a.id, "--instance", inst.id], { expect: 7 });
    await J("team member instance unbind", ["team", "member", "instance", "unbind", a.id]);
    await J("team member reset", ["team", "member", "reset", tid2, a.id, "--yes"], { expect: 6 });
    const replaced = await J("team member replace", ["team", "member", "replace", tid2, a.id, "--member-name", "b", "--member-harness", "mock"]);
    await J("team archive", ["team", "archive", tid2, "--yes"]);
    // mission extras
    const m2 = (await J("mission create 2", ["mission", "create", "--title", "second mission", "--purpose", "p", "--objective", "o"])).json.mission;
    const contract = { ...m2.contract, title: "second mission v2" };
    writeFileSync(join(dir, "contract.json"), JSON.stringify({ base_version: 1, contract, change_summary: "rename" }));
    await J("mission contract-set", ["mission", "contract-set", m2.id, "--body-file", join(dir, "contract.json")]);
    await J("mission policy-evaluate", ["mission", "policy-evaluate", m2.id, "--request", JSON.stringify({ action: "read_only", summary: "look" })]);
    const fe2 = (await J("mission fresh-eyes-run 2", ["mission", "fresh-eyes-run", m2.id, "--harness", "mock", "--prepare-only", "true"])).json;
    // B11/B12：intake 对话（mock 明写演练）、反馈队列
    const intake = (await J("mission intake-start", ["mission", "intake-start", "--vision", "整理笔记", "--harness", "mock", "--rehearsal", "true", "--timezone", "Asia/Shanghai"])).json.intake;
    await J("mission intake-list", ["mission", "intake-list"]);
    await J("mission intake-show", ["mission", "intake-show", intake.id]);
    await J("mission intake-answer", ["mission", "intake-answer", intake.id, "--text", "十篇，周预算五百万"]);
    const intakeMission = (await J("mission intake-confirm", ["mission", "intake-confirm", intake.id, "--contract", JSON.stringify({ ...m2.contract, title: "intake 使命" }), "--budget", JSON.stringify({ hard_limit_tokens: 5000000, period: "weekly" })])).json.mission;
    assert.equal(intakeMission.lead_session_id, intake.session_id, "lead 是谈契约那个会话本人");
    const intake2 = (await J("mission intake-start 2", ["mission", "intake-start", "--vision", "另一个", "--harness", "mock", "--rehearsal", "true"])).json.intake;
    await J("mission intake-abandon", ["mission", "intake-abandon", intake2.id]);
    await J("mission feedback", ["mission", "feedback", intakeMission.id, "--content", "优先红石篇"]);
    await J("mission feedback-list", ["mission", "feedback-list", intakeMission.id]);
    const runId = fe2.review_run.id;
    await J("mission fresh-eyes-report", ["mission", "fresh-eyes-report", m2.id, runId, "--summary", "fine", "--findings", JSON.stringify([{ title: "f1", category: "quality", severity: "low", observation: "saw it" }])]);
    const findings = (await J("mission fresh-eyes-findings", ["mission", "fresh-eyes-findings", m2.id, runId])).json;
    const fid = findings.findings?.[0]?.id;
    assert.ok(fid); await J("mission fresh-eyes-dispose", ["mission", "fresh-eyes-dispose", m2.id, runId, fid, "--disposition", "adopt"]);
    const agentId = fe2.reviewer_agent_id;
    await J("agent show", ["agent", "show", agentId]);
    await J("agent binding-set", ["agent", "binding-set", agentId, "--harness", "mock", "--reason", "cli test"], { expect: 6 });
    await J("agent derive reviewer refused", ["agent", "derive", agentId, "--mission", m2.id, "--name", "scout-agent"], { expect: 6 });
    // B11 之后 intake 使命有真 lead，派生和激活不用再标没测：从 lead
    // 派生（显式选一条使命记忆继承），激活真建会话进使命团队。
    const leadAgentId = intakeMission.lead_agent_id;
    assert.ok(leadAgentId, "intake 使命该有 lead Agent");
    const derived = await J("agent derive", ["agent", "derive", leadAgentId, "--mission", intakeMission.id, "--name", "scout-agent", "--harness", "mock"]);
    const derivedId = derived.json?.agent?.id;
    assert.ok(derivedId, JSON.stringify(derived.json));
    const activated = await J("agent activate", ["agent", "activate", derivedId]);
    assert.ok(activated.json.session_id, "激活真建会话，不只改状态字段");
    assert.ok(activated.json.team_member_id, "激活真进使命团队");
    await J("agent binding-set", ["agent", "binding-set", derivedId, "--harness", "mock", "--reason", "cli test"]);
    await J("mission start 2", ["mission", "start", m2.id]);
    await J("mission wake", ["mission", "wake", m2.id, "--reason", "cli test"]);
    await new Promise(r => setTimeout(r, 1500));
    await J("mission stop 2", ["mission", "stop", m2.id, "--yes"]);
    // native / auth import plans
    const nativeDir = join(dir, "native"); mkdirSync(join(nativeDir, "skills"), { recursive: true });
    writeFileSync(join(nativeDir, "skills", "a.md"), "# skill\n");
    writeFileSync(join(nativeDir, "settings.json"), "{}");
    const nplan = await J("instance native-import-plan", ["instance", "native-import-plan", inst.id, "--source", nativeDir]);
    await J("import-plan confirm-native", ["import-plan", "confirm-native", nplan.json.plan.id, "--paths", "skills/a.md"]);
    const aplan = await J("instance auth-import-plan", ["instance", "auth-import-plan", inst.id, "--source", nativeDir]);
    const notifs = (await J("notification list 2", ["notification", "list"])).json;
    const nid = notifs.notifications?.[0]?.id;
    assert.ok(nid, "审查完成该产生通知"); await J("notification read", ["notification", "read", nid]);
    // error paths for the rest
    await run("install versions ghost", ["install", "versions", "ghost"], { expect: 4 });
    await run("login-attempt show ghost", ["login-attempt", "show", "ghost"], { expect: 4 });
    await run("approval show ghost", ["approval", "show", "ghost"], { expect: 4 });
    await run("team task merge none", ["team", "task", "merge", tid, task.id], { expect: 6 });
    await run("session instance bind mismatch", ["session", "instance", "bind", s.id, "--instance", inst.id, "--json"], { expect: 7 });
    await J("session instance after bind", ["session", "instance", s.id]);
    await J("session instance unbind", ["session", "instance", "unbind", s.id]);
    { await J("backup restore --wait", ["backup", "restore", bid, "--yes", "--wait"]); await J("backup delete", ["backup", "delete", bid, "--yes"]); }

    // deletes + lifecycle
    await J("instance delete clone", ["instance", "delete", clone.id, "--yes"]);
    await J("account delete", ["account", "delete", account.id, "--yes"]);
    const doomed = (await J("session create doomed", ["session", "create", "--harness", "mock"])).json.session;
    await J("session delete", ["session", "delete", doomed.id, "--yes"]);
    await run("confirm needs yes", ["session", "delete", s.id], { expect: 2 });

    // 第六阶段调度线：唤醒/扩展/急停/预飞真跑一遍
    await J("runtime presence", ["runtime", "presence"]);
    const reqRec = (await J("user-request record", ["user-request", "record", "--session-id", s.id, "--text", "明早九点提醒我看结果"])).json;
    assert.ok(reqRec.id);
    const wake = (await J("wake create", ["wake", "create", "--owner-kind", "session", "--owner-id", s.id, "--kind", "daily", "--time-of-day", "09:00", "--timezone", "Asia/Shanghai", "--user-request", "明早九点提醒我看结果", "--prompt", "看结果"])).json.wake;
    await J("wake list", ["wake", "list"]);
    await J("wake show", ["wake", "show", wake.id]);
    await J("wake update", ["wake", "update", wake.id, "--status", "paused"]);
    await J("wake tick", ["wake", "tick"]);
    const rule = (await J("extension create", ["extension", "create", "--kind", "rule", "--name", "style", "--content", "先说结论", "--priority", "1"])).json.extension;
    await J("extension list", ["extension", "list"]);
    await J("extension show", ["extension", "show", rule.id]);
    await J("extension update", ["extension", "update", rule.id, "--priority", "2"]);
    await J("extension enable", ["extension", "enable", rule.id]);
    await J("extension diagnose", ["extension", "diagnose", rule.id]);
    await J("extension disable", ["extension", "disable", rule.id]);
    await J("extension remove", ["extension", "remove", rule.id, "--yes"]);
    await J("ops running", ["ops", "running"]);
    await J("ops stop missing", ["ops", "stop", "turn", "no-such"]);
    await J("ops digest", ["ops", "digest", "--hours", "12"]);
    await J("ops notification-prefs", ["ops", "notification-prefs"]);
    await J("ops notification-prefs-set", ["ops", "notification-prefs-set", "--quiet-hours", JSON.stringify({ start: "23:00", end: "07:00", timezone: "Asia/Shanghai" })]);
    await J("ops emergency-stop", ["ops", "emergency-stop", "--yes", "--reason", "cli test"]);
    await J("ops resume", ["ops", "resume"]);
    await J("dispatch concurrency", ["dispatch", "concurrency"]);
    await J("dispatch concurrency-set", ["dispatch", "concurrency-set", "--global", "4", "--per-harness", "2"]);
    await J("team task-contract", ["team", "task-contract", task.id, "--category", "coding", "--complexity", "3"]);
    await J("session preflight", ["session", "preflight", s.id, "--draft", "继续"]);
    await J("session preflight-accuracy", ["session", "preflight-accuracy", s.id]);
    await J("budget dashboard", ["budget", "dashboard", "--days", "7"]);
    await J("budget waste-review", ["budget", "waste-review"]);
    await J("budget export", ["budget", "export", "--days", "7"]);
    await J("server stop", ["server", "stop", "--yes"]);
    await run("server status after stop", ["server", "status"], { expect: 5 });
    await J("server start", ["server", "start"]);
    await J("server start again", ["server", "start"]);
    await J("server stop final", ["server", "stop", "--yes"]);  });
});

describe("CLI 审批与实例会话（脚本化适配器）", () => {
  const apps: TestApp[] = [];
  after(async () => { for (const app of apps) await app.close(); });

  /** 想写文件、但必须先过审批的适配器。形状照 A7 的测试适配器。 */
  function writingAdapter(): HarnessAdapter {
    return {
      id: "codex",
      protocol_version: ADAPTER_PROTOCOL_VERSION,
      async describe() {
        return {
          id: "codex", name: "脚本化 Codex（CLI 测试）", description: "测试用",
          installed: true, version: "0.0.0", auth_state: "configured", kind: "real",
          install_state: "configured", availability: "unverified", unavailable_reason: null,
          capabilities: {
            streaming: true, resume: true, cancel: true, models: false, slots: false,
            profiles: false, permission_modes: ["read-only", "workspace-write", "danger-full-access"], efforts: [],
          },
          models: [],
        } as never;
      },
      run(input) {
        const events = (async function* (): AsyncGenerator<AdapterEvent> {
          const target = input.text.trim();
          if (!input.approval) {
            yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:text:0`, delta: "没有审批通道" } };
            return;
          }
          const outcome = await input.approval({
            channel: "native_rpc",
            action_kind: "file_write",
            tool_name: "item/fileChange/requestApproval",
            summary: `写文件：${target}`,
            params: { file_path: target },
            target,
            supports_modify: false,
          });
          if (outcome.decision !== "deny") {
            mkdirSync(join(target, ".."), { recursive: true });
            writeFileSync(target, "written");
          }
          yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:text:0`, delta: outcome.decision === "deny" ? "被拒，没写" : "写了" } };
        })();
        return { events, cancel: async () => undefined };
      },
    };
  }

  it("CLI 接上已在跑的服务端，审批拒绝后文件真没写，重放是冲突", async () => {
    const app = await boot([writingAdapter()]);
    apps.push(app);
    // 关键点：CLI 只给了数据目录。它读 runtime/server.json 接上这个实例，
    // 和桌面开着时在终端敲命令是同一条路。
    const { run, J } = makeRunner(app.dir);
    assert.equal((await J("server status", ["server", "status"])).json.running, true);

    const work = join(app.dir, "work");
    mkdirSync(work, { recursive: true });
    const target = join(app.dir, "outside.txt");
    const session = sessionOf((await api(app, "POST", "/api/v1/sessions", {
      body: { harness: "codex", workspace_path: work },
    })).json);
    await J("session send", ["session", "send", session.id, target]);
    // 等轮次真阻塞在审批上。
    let item: Json = null;
    for (let i = 0; i < 50 && !item; i += 1) {
      const inbox = (await J("approval list", ["approval", "list", "--status", "pending"])).json;
      item = inbox.items[0] ?? null;
      if (!item) await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(item, "审批收件箱里该有一条");
    assert.equal((await J("approval show", ["approval", "show", item.id])).json.item.id, item.id);
    // CLI 自己取 action_hash 和 version，用户不用抄。
    await J("approval decide deny", ["approval", "decide", item.id, "--decision", "deny", "--reason", "不许写外面"]);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(existsSync(target), false, "拒绝之后文件不许存在");
    // 重放同一条：服务端 409，CLI 退出 6。
    await run("approval replay", ["approval", "decide", item.id, "--decision", "allow_once", "--json"], { expect: 6 });

    // 第二条走批量，批准后文件真写出来。
    const target2 = join(app.dir, "allowed.txt");
    await J("session send 2", ["session", "send", session.id, target2]);
    let second: Json = null;
    for (let i = 0; i < 50 && !second; i += 1) {
      const inbox = (await J("approval list 2", ["approval", "list", "--status", "pending"])).json;
      second = inbox.items[0] ?? null;
      if (!second) await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(second);
    // 写到工作区外面是高风险，服务端不许批量批准。CLI 必须报 6，
    // 不能因为 HTTP 200 就说批成了。
    const batch = await J("approval decide-many 高风险", ["approval", "decide-many", second.id, "--decision", "allow_once"], { expect: 6 });
    assert.equal(batch.json.results[0].ok, false);
    await J("approval decide allow", ["approval", "decide", second.id, "--decision", "allow_once"]);
    for (let i = 0; i < 50 && !existsSync(target2); i += 1) await new Promise((r) => setTimeout(r, 200));
    assert.equal(existsSync(target2), true, "批准之后文件该写出来");
  });

  it("--server 指错地址时明确失败，不在本地另开一个冒充", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-cli-server-"));
    const { run } = makeRunner(dir);
    await run("bad server", ["health", "--server", "http://127.0.0.1:1", "--timeout", "3"], { expect: 5 });
    assert.equal(existsSync(join(dir, "runtime", "server.json")), false, "不该偷偷拉起本地服务端");
  });
});

describe("CLI 第七阶段线一（mock 执行器，验接线不是真模型）", () => {
  const apps: TestApp[] = [];
  after(async () => { for (const app of apps) await app.close(); });

  async function waitSessionSettled(
    app: TestApp,
    sessionId: string,
    terminalStatuses: readonly string[] = ["idle"],
    timeoutMs = 15_000,
  ): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    let status = "unknown";
    while (Date.now() < deadline) {
      const cur = sessionOf((await api(app, "GET", `/api/v1/sessions/${sessionId}`)).json);
      status = cur.status;
      if (terminalStatuses.includes(status)) return status;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.fail(`会话 ${sessionId} 在 ${timeoutMs}ms 内未进入 [${terminalStatuses.join(", ")}]（最后状态：${status}）`);
  }

  it("项目、附件、草稿、队列、交接、搜索、生命周期、产物全走 CLI 正门", async () => {
    const writer: HarnessAdapter = {
      id: "writer",
      protocol_version: ADAPTER_PROTOCOL_VERSION,
      async describe() {
        return {
          id: "writer", name: "writer", description: "脚本写文件适配器，只验 CLI 产物/基线接线",
          installed: true, version: "1", auth_state: "configured" as const, kind: "real" as const,
          install_state: "configured" as const, availability: "ready" as const, unavailable_reason: null,
          capabilities: { streaming: true, resume: true, cancel: true, models: true, slots: false, profiles: false, permission_modes: ["default"], efforts: [] },
          models: [{ id: "writer-m", label: "Writer", is_default: true }],
        };
      },
      run(input: AdapterRunInput) {
        const produce = async function* (): AsyncGenerator<AdapterEvent> {
          for (const m of input.text.matchAll(/\[write:([^:\]]+):([^\]]*)\]/g)) {
            if (input.workspace_path) writeFileSync(join(input.workspace_path, m[1]!), m[2]!);
          }
          yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: "已写入" } };
        };
        return { events: produce(), cancel: async () => undefined };
      },
    };
    const app = await boot([new MockAdapter(), writer]);
    apps.push(app);
    const { J } = makeRunner(app.dir);
    const ws = mkdtempSync(join(tmpdir(), "nxc7-cli-ws-"));
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: ws });
    writeFileSync(join(ws, "README.md"), "# 项目\n");
    spawnSync("git", ["add", "."], { cwd: ws });
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: ws });

    const project = (await J("project add", ["project", "add", ws])).json.project;
    assert.equal(project.is_git, true);
    await J("project list", ["project", "list"]);
    await J("project show", ["project", "show", project.id]);
    await J("project files", ["project", "files", project.id]);
    await J("project git", ["project", "git", project.id]);
    await J("project terminal", ["project", "terminal", project.id]);
    await J("input capabilities", ["input", "capabilities"]);

    const session = (await J("session create --project", ["session", "create", "--harness", "mock", "--title", "CLI 线一", "--project", project.id])).json.session;
    assert.equal(session.project_id, project.id);
    await J("session last-selection", ["session", "last-selection"]);

    const noteFile = join(ws, "日志.txt");
    writeFileSync(noteFile, "错误码 E7391\n");
    const attached = await J("session attach", ["session", "attach", session.id, noteFile]);
    assert.equal(attached.json.attachment.kind, "text");
    await J("session attachments", ["session", "attachments", session.id]);
    const sent = await J("session send --file", ["session", "send", session.id, "--wait", "--file", noteFile, "看日志里的红石比较器问题"]);
    assert.equal(sent.json.status, "succeeded");

    await J("session draft-set", ["session", "draft-set", session.id, "--text", "没写完"]);
    assert.equal((await J("session draft", ["session", "draft", session.id])).json.draft.text, "没写完");
    await J("session draft-clear", ["session", "draft-clear", session.id]);

    const queued = await J("session queue-add", ["session", "queue-add", session.id, "排队的话"]);
    const itemId = queued.json.queue_item.id;
    await J("session queue", ["session", "queue", session.id]);
    await J("session queue-update", ["session", "queue-update", session.id, itemId, "--text", "改过的排队话"]);
    await J("session queue-reorder", ["session", "queue-reorder", session.id, "--ids", itemId]);
    const extra = await J("session queue-add 2", ["session", "queue-add", session.id, "删我"]);
    await J("session queue-remove", ["session", "queue-remove", session.id, extra.json.queue_item.id]);
    await J("session queue-drain", ["session", "queue-drain", session.id]);

    await J("session handoff-preview", ["session", "handoff-preview", session.id]);
    const handed = await J("session handoff", ["session", "handoff", session.id, "--harness", "mock", "--note", "接着"]);
    await J("session handoffs", ["session", "handoffs", handed.json.session.id]);
    await J("session continue", ["session", "continue", handed.json.session.id]);
    // session continue 走异步 HTTP 202：归档前必须等会话确定性回到 idle，
    // 否则快跑时会在轮次未收尾前撞上 NXC-SESSION-BUSY（不靠固定 sleep）。
    await waitSessionSettled(app, handed.json.session.id, ["idle"]);

    const found = await J("search", ["search", "红石比较器"]);
    assert.ok(found.json.hits.length >= 1);
    const out = join(ws, "导出.md");
    await J("session export", ["session", "export", session.id, "--format", "md", "--out", out]);
    assert.ok(readFileSync(out, "utf8").includes("CLI 线一"));
    await J("session archive", ["session", "archive", handed.json.session.id]);
    await J("session list archived", ["session", "list", "--archived", "1"]);
    await J("session restore", ["session", "restore", handed.json.session.id]);

    await J("artifact list", ["artifact", "list", "--session-id", session.id]);
    // 产物与基线全链：真 Git 工作区里跑脚本写文件适配器，让 runtime 自己抓基线和 diff。
    const artSession = (await J("session create writer", ["session", "create", "--harness", "writer", "--title", "产物测试", "--project", project.id])).json.session;
    const artSent = await J("session send writer", ["session", "send", artSession.id, "--wait", "改文件 [write:note-cli.txt:CLI 产物内容]"]);
    assert.equal(artSent.json.status, "succeeded");
    await J("session baseline", ["session", "baseline", artSession.id, artSent.json.turn_id]);
    const artList = (await J("artifact list writer", ["artifact", "list", "--session-id", artSession.id])).json.artifacts as { id: string; kind: string }[];
    const fileArt = artList.find((a) => a.kind === "file");
    assert.ok(fileArt, "应捕获 note-cli.txt 文件产物");
    await J("artifact show", ["artifact", "show", fileArt.id]);
    const artPreview = await J("artifact preview", ["artifact", "preview", fileArt.id]);
    assert.ok(JSON.stringify(artPreview.json).includes("CLI 产物内容"));
    const artOut = join(ws, "产物导出.txt");
    await J("artifact export", ["artifact", "export", fileArt.id, "--out", artOut]);
    assert.ok(readFileSync(artOut, "utf8").includes("CLI 产物内容"));
    await J("artifact reveal", ["artifact", "reveal", fileArt.id]);

    // 失败轮次重试：mock 真报失败，retry 重新排队/执行，等回到 idle 免得关库竞态。
    const failSession = (await J("session create retry", ["session", "create", "--harness", "mock", "--title", "重试测试"])).json.session;
    await J("session send fail", ["session", "send", failSession.id, "--wait", "炸 [fail]"], { expect: 1 });
    await J("session retry", ["session", "retry", failSession.id]);
    await waitSessionSettled(app, failSession.id, ["idle", "error"]);

    await J("lifecycle show", ["lifecycle", "show"]);
    await J("lifecycle retention", ["lifecycle", "retention", "--orphan-days", "30"]);
    await J("lifecycle cleanup-preview", ["lifecycle", "cleanup-preview"]);
    await J("lifecycle cleanup", ["lifecycle", "cleanup", "--kinds", "empty_drafts", "--confirm", "--yes"]);
    await J("project update", ["project", "update", project.id, "--name", "改过名的项目"]);
    const dl = join(ws, "下载附件.txt");
    await J("session attachment-download", ["session", "attachment-download", attached.json.attachment.id, "--out", dl]);
    assert.ok(readFileSync(dl, "utf8").includes("E7391"));
    await J("session attachment-remove", ["session", "attachment-remove", session.id, attached.json.attachment.id, "--yes"]);
    await J("project remove", ["project", "remove", project.id, "--yes"]);
    assert.ok(existsSync(ws), "取消注册不碰目录");

    // 第七阶段可靠性线 CLI：诊断、执行策略（含 stage7 新动作）、使命策略覆盖项、离线 db 工具。
    await J("diagnostics show", ["diagnostics", "show"]);
    const bundle = await J("diagnostics export", ["diagnostics", "export"]);
    assert.ok(existsSync(bundle.json.path));
    await J("security execution-policy", ["security", "execution-policy"]);
    await J("security execution-policy-set", ["security", "execution-policy-set", "--actions", JSON.stringify({ data_export: "confirm", attachment_upload: "confirm" })]);
    const out2 = join(ws, "导出2.md");
    await J("session export denied without confirm", ["session", "export", session.id, "--format", "md", "--out", out2], { expect: 6 });
    await J("session export confirmed", ["session", "export", session.id, "--format", "md", "--out", out2, "--confirm"]);
    await J("session send --file --confirm", ["session", "send", session.id, "--wait", "--file", noteFile, "--confirm", "带确认上传"]);
    await J("security execution-policy-set reset", ["security", "execution-policy-set", "--actions", JSON.stringify({ data_export: "allow", attachment_upload: "allow" })]);

    const m = (await J("mission create rel", ["mission", "create", "--title", "策略测试使命", "--purpose", "验覆盖项", "--objective", "过"])).json;
    const midRel = m.mission?.id ?? m.id;
    await J("mission policy", ["mission", "policy", midRel]);
    await J("mission policy-overrides", ["mission", "policy-overrides", midRel, "--overrides", JSON.stringify({ memory_write: "requires_approval" })]);
    const delTeam = (await J("team create del", ["team", "create", "--parent-session", session.id, "--name", "待删队", "--lead-name", "lead", "--lead-harness", "mock"])).json;
    const delTeamId = delTeam.team?.id ?? delTeam.id;
    await J("security execution-policy-set cleanup confirm", ["security", "execution-policy-set", "--actions", JSON.stringify({ data_cleanup: "confirm" })]);
    await J("mission delete denied without confirm", ["mission", "delete", midRel, "--yes"], { expect: 6 });
    await J("mission delete", ["mission", "delete", midRel, "--confirm", "1", "--yes"]);
    await J("team delete", ["team", "delete", delTeamId, "--confirm", "1", "--yes"]);
    await J("security execution-policy-set cleanup reset", ["security", "execution-policy-set", "--actions", JSON.stringify({ data_cleanup: "allow" })]);

    await J("db check", ["db", "check"]);
    await J("db snapshots", ["db", "snapshots"]);
    await J("db restore-snapshot while running", ["db", "restore-snapshot", "missing.db", "--yes"], { expect: 6 });

    // 离线 db restore-snapshot 真跑一次（独立空目录、没起服务端）。
    const offlineDir = mkdtempSync(join(tmpdir(), "nc-cli-offline-db-"));
    try {
      const offlineStore = new Store(offlineDir);
      offlineStore.setKv("cli.restore.marker", "before", new Date().toISOString());
      const snap = takeDatabaseSnapshot(offlineStore.db, offlineStore.databaseFile, { schemaVersion: 19, reason: "cli-test" });
      offlineStore.setKv("cli.restore.marker", "after", new Date().toISOString());
      offlineStore.close();
      const runOffline = makeRunner(offlineDir);
      const restored = await runOffline.run("db restore-snapshot offline", ["db", "restore-snapshot", snap.name, "--yes", "--json"]);
      assert.equal(restored.status, 0, restored.stderr);
      const reopened = new Store(offlineDir);
      assert.equal(reopened.getKv("cli.restore.marker"), "before");
      reopened.close();
    } finally {
      rmSync(offlineDir, { recursive: true, force: true });
    }
  });
});
