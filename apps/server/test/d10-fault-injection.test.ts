/**
 * D10 故障注入：真杀进程，不是 mock 抛异常。
 *
 * 子进程跑编译后的产品代码，在屏障处报到挂住，父进程 SIGKILL
 * （Windows 上 kill() 是 TerminateProcess，同样没清理机会）。
 * mock 抛异常验的是 catch 写得对不对；这里验的是断电那一刻
 * 磁盘上到底留下了什么、重启后系统怎么说实话。
 *
 * 这套进 CI 的 process 分片：每个场景一个子进程，屏障同步不靠
 * sleep，本地整套几秒。磁盘满用 RLIMIT_FSIZE 真造（POSIX），
 * Windows 没这个机制，如实 skip 并在文档里说清哪边真跑过。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/app.js";
import { BackupCenter } from "../src/backup/service.js";
import { CredentialService } from "../src/credentials/service.js";
import { Store } from "../src/db.js";
import {
  DatabaseOpenError, inspectDatabase, listDatabaseSnapshots, openGuardedDatabase,
  restoreDatabaseSnapshot,
} from "../src/db-guard.js";
import { DiagnosticsService } from "../src/diagnostics.js";
import { WakeService } from "../src/scheduling/wakes.js";
import { EmergencyStop } from "../src/security/emergency-stop.js";

const CHILD = fileURLToPath(new URL("./support-fault-child.js", import.meta.url));
const scratch = () => mkdtempSync(join(tmpdir(), "nxc-fault-"));

/** 起子进程，等它到屏障，然后真杀。返回屏障报到内容。 */
async function killAtBarrier(scenario: string, dir: string, arg?: string): Promise<Record<string, unknown>> {
  const barrier = join(dir, `barrier-${scenario}.json`);
  const child: ChildProcess = spawn(process.execPath, [CHILD, scenario, dir, barrier, ...(arg ? [arg] : [])], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (c) => { stderr += c; });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const deadline = Date.now() + 60_000;
  while (!existsSync(barrier)) {
    if (existsSync(`${barrier}.error`)) throw new Error(`子进程 ${scenario} 自己死了：${readFileSync(`${barrier}.error`, "utf8")}`);
    if (child.exitCode !== null) throw new Error(`子进程 ${scenario} 没到屏障就退了（${child.exitCode}）：${stderr}`);
    if (Date.now() > deadline) { child.kill("SIGKILL"); throw new Error(`子进程 ${scenario} 60 秒没到屏障：${stderr}`); }
    await new Promise((r) => setTimeout(r, 25));
  }
  const detail = JSON.parse(readFileSync(barrier, "utf8")) as Record<string, unknown>;
  child.kill("SIGKILL");
  await exited;
  return detail;
}

function seedV1(dir: string): void {
  const { db } = openGuardedDatabase({
    file: join(dir, "fault.db"), migrationsTable: "schema_migrations",
    migrations: [{ version: 1, apply: (d) => d.exec("CREATE TABLE keep (id TEXT PRIMARY KEY, note TEXT)") }],
  });
  db.prepare("INSERT INTO keep VALUES ('precious', '别丢')").run();
  db.close();
}

describe("D10 故障注入（真杀进程）", () => {
  it("迁移事务提交前杀进程：半版迁移不留痕，快照在，重启能继续", async () => {
    const dir = scratch();
    seedV1(dir);
    await killAtBarrier("migration", dir);

    const db = new DatabaseSync(join(dir, "fault.db"), { readOnly: true });
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as unknown as { name: string }[]).map((r) => r.name);
    assert.ok(!tables.includes("half"), "半版迁移的表不许留下来");
    assert.deepEqual((db.prepare("SELECT id FROM keep").all() as unknown as { id: string }[]).map((r) => r.id), ["precious"]);
    assert.deepEqual((db.prepare("SELECT version FROM schema_migrations").all() as unknown as { version: number }[]).map((r) => r.version), [1]);
    db.close();

    const snapshots = listDatabaseSnapshots(join(dir, "fault.db"));
    assert.equal(snapshots.length, 1, "迁移前快照必须已经在盘上");
    assert.equal(snapshots[0]!.schema_version, 1);

    // 重启：迁移照常跑完，旧数据还在。
    const reopened = openGuardedDatabase({
      file: join(dir, "fault.db"), migrationsTable: "schema_migrations",
      migrations: [
        { version: 1, apply: (d) => d.exec("CREATE TABLE keep (id TEXT PRIMARY KEY, note TEXT)") },
        { version: 2, apply: (d) => d.exec("CREATE TABLE half (id TEXT PRIMARY KEY)") },
      ],
    });
    assert.deepEqual(reopened.migrated, [2]);
    assert.equal((reopened.db.prepare("SELECT COUNT(*) AS n FROM keep").get() as { n: number }).n, 1);
    reopened.db.close();
  });

  it("普通事务中途杀进程：WAL 回滚，未提交的不出现", async () => {
    const dir = scratch();
    seedV1(dir);
    await killAtBarrier("transaction", dir);
    const db = new DatabaseSync(join(dir, "fault.db"));
    assert.deepEqual((db.prepare("SELECT id FROM keep").all() as unknown as { id: string }[]).map((r) => r.id), ["precious"]);
    assert.equal((db.prepare("PRAGMA integrity_check").get() as Record<string, string>)["integrity_check"], "ok");
    db.close();
  });

  it("在跑轮次时杀服务端：轮次和工具账都 unknown，会话 idle，不自动重做", async () => {
    const dir = scratch();
    const detail = await killAtBarrier("slow-turn", dir);
    const app = await createApp({ ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "fault-token" });
    try {
      const turn = app.store.db.prepare("SELECT status, error_json FROM turns WHERE id = ?").get(detail["turn_id"] as string) as unknown as { status: string; error_json: string };
      assert.equal(turn.status, "unknown");
      assert.match(turn.error_json, /可能|may/);
      const session = app.store.getSession(detail["session_id"] as string)!;
      assert.equal(session.status, "idle");
      const tool = app.store.db.prepare("SELECT status, finished_at FROM tool_call_log WHERE call_id = 'call-1'").get() as unknown as { status: string; finished_at: string | null };
      assert.equal(tool.status, "unknown", "幂等账的 running 不许永远停着");
      assert.ok(tool.finished_at);
      // 诊断面看得见这两笔账。
      const diag = new DiagnosticsService(app.store, dir).snapshot() as { unknown: { turns: unknown[]; tool_calls: unknown[] } };
      assert.equal(diag.unknown.turns.length, 1);
      assert.equal(diag.unknown.tool_calls.length, 1);
    } finally {
      await app.close();
    }
  });

  it("唤醒认领后杀进程：重启标 unknown，计划已推进，不重复发", async () => {
    const dir = scratch();
    await killAtBarrier("wake", dir);
    const wakeId = readFileSync(join(dir, "wake-id"), "utf8");
    const store = new Store(dir);
    let fired = 0;
    const wakes = new WakeService(store, { postMessage: async () => { fired += 1; } });
    assert.equal(wakes.recover(), 1);
    const row = store.db.prepare("SELECT status, last_result, next_wake_at FROM wake_schedules WHERE id = ?").get(wakeId) as unknown as { status: string; last_result: string; next_wake_at: string };
    assert.match(row.last_result, /^unknown:/);
    assert.ok(Date.parse(row.next_wake_at) > Date.now(), "计划在认领时已经推进到下一周期");
    const tick = await wakes.tick();
    assert.equal(tick.fired, 0, "旧代码在这里会把同一次唤醒再发一遍");
    assert.equal(fired, 0);
    store.db.close();
  });

  it("紧急停止按下后杀进程：重启闸还在，唤醒整轮冻结", async () => {
    const dir = scratch();
    await killAtBarrier("emergency", dir);
    const store = new Store(dir);
    assert.equal(new EmergencyStop(store).engaged(), true);
    let fired = 0;
    const wakes = new WakeService(store, { postMessage: async () => { fired += 1; } });
    store.db.prepare("INSERT INTO sessions (id,title,harness,status,adapter_protocol_version,created_at,updated_at) VALUES ('s1','t','mock','idle',1,'t','t')").run();
    const wake = wakes.create({ owner_kind: "session", owner_id: "s1", kind: "once", at: new Date(Date.now() - 5000).toISOString(), prompt: "醒", user_request: "叫我" });
    const frozen = await wakes.tick();
    assert.equal(frozen.emergency_stop, true);
    assert.equal(fired, 0);
    // 冻结不消费：解除后错过的只补一次。
    new EmergencyStop(store).release("owner");
    const after = await wakes.tick();
    assert.equal(after.fired, 1);
    assert.equal(fired, 1);
    assert.equal((store.db.prepare("SELECT status FROM wake_schedules WHERE id=?").get(wake.id) as unknown as { status: string }).status, "fired");
    store.db.close();
  });

  it("备份恢复应用到一半杀进程：重启按 journal 整体回滚，没有半套数据", async () => {
    const dir = scratch();
    const store = new Store(dir);
    store.db.prepare("INSERT INTO sessions (id,title,harness,status,adapter_protocol_version,created_at,updated_at) VALUES ('before','恢复前','mock','idle',1,'t','t')").run();
    const credentials = new CredentialService(store, dir, { backend: "passphrase_vault" });
    credentials.initialize("fault-vault-passphrase");
    const center = new BackupCenter(store, { dataDir: dir, homeDir: join(dir, "home"), credentials });
    const job = await center.createBackupJob({ scope: { mode: "harnesses", harnesses: ["mock"] }, preset: "custom", custom_categories: ["database","settings"] } as never);
    // 等备份任务真跑完（轮询任务状态，不是睡固定时长）。
    const deadline = Date.now() + 30_000;
    let backupId = "";
    while (Date.now() < deadline) {
      const current = center.getJob(job.id);
      if (current.status === "succeeded") { backupId = current.backup_id ?? ""; break; }
      if (current.status === "failed") throw new Error(`备份失败：${JSON.stringify(current.error)}`);
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(backupId, "备份没跑完");
    // 备份之后的数据：恢复成功它会消失；恢复被杀并回滚，它必须还在。
    store.db.prepare("INSERT INTO sessions (id,title,harness,status,adapter_protocol_version,created_at,updated_at) VALUES ('after','备份后','mock','idle',1,'t','t')").run();
    store.db.close();

    await killAtBarrier("restore", dir, backupId);

    const reopened = new Store(dir);
    const creds2 = new CredentialService(reopened, dir, { backend: "passphrase_vault" });
    creds2.unlock("fault-vault-passphrase");
    const recovered = new BackupCenter(reopened, { dataDir: dir, homeDir: join(dir, "home"), credentials: creds2 });
    assert.ok(recovered.startupRecovery, "journal 恢复要明说，不能悄悄回滚");
    const ids = (reopened.db.prepare("SELECT id FROM sessions ORDER BY id").all() as unknown as { id: string }[]).map((r) => r.id);
    assert.deepEqual(ids, ["after", "before"], "半套恢复不许留下：要么全恢复，要么原样");
    reopened.db.close();
  });

  it("8.7 唤醒冻结：暂停后杀进程重启，不触发不吞单；恢复后恰好补发一次", async () => {
    const dir = scratch();
    await killAtBarrier("wake-freeze-pause", dir);
    const wakeId = readFileSync(join(dir, "wake-freeze-id"), "utf8");
    const store = new Store(dir);
    let fired = 0;
    const wakes = new WakeService(store, { postMessage: async () => { fired += 1; } });
    try {
      const whilePaused = await wakes.tick();
      assert.equal(whilePaused.fired, 0);
      assert.equal(fired, 0);
      const pausedRow = store.db.prepare("SELECT status FROM wake_schedules WHERE id = ?").get(wakeId) as { status: string };
      assert.equal(pausedRow.status, "paused", "重启后冻结态必须保留");

      wakes.patch(wakeId, { status: "active" });
      const afterResume = await wakes.tick();
      assert.equal(afterResume.fired, 1);
      assert.equal(fired, 1);
      const firedRow = store.db.prepare("SELECT status FROM wake_schedules WHERE id = ?").get(wakeId) as { status: string };
      assert.equal(firedRow.status, "fired");
    } finally {
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("8.7 租约续租与过期回收：死进程过期租约重启被标 interrupted，活租约续租延长过期点", async () => {
    const dir = scratch();
    await killAtBarrier("mission-lease", dir);
    const app = await createApp(
      { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "lease-token" },
      undefined,
      { missions: { startWorker: false } },
    );
    try {
      // 1. 触发一次 missionWorker tick 恢复死进程的过期租约
      await app.missionWorker.tick();
      const deadCycle = app.store.db.prepare("SELECT status, summary, lease_owner FROM mission_cycles WHERE id = 'c-lease'").get() as {
        status: string;
        summary: string | null;
        lease_owner: string | null;
      };
      assert.equal(deadCycle.status, "interrupted", "过期死租约必须被回收为 interrupted");
      assert.match(deadCycle.summary ?? "", /进程重启中断|租约过期|lease|restart/i);
      assert.equal(deadCycle.lease_owner, null);

      // 2. 记忆任务真实租约续租验证（lease_expires_at 前推）
      const scope = app.memory.createScope({ kind: "owner" }, { kind: "user", name: "lease-scope", owner: "owner" });
      const ts = new Date().toISOString();
      app.memory.store.insertMemoryJob({
        id: "mj-lease",
        kind: "extract",
        scope_id: scope.id,
        mission_id: null,
        agent_id: null,
        cycle_id: null,
        status: "pending",
        idempotency_key: "lease-dk",
        payload_json: "{}",
        result_json: null,
        error_json: null,
        attempts: 0,
        max_attempts: 3,
        lease_owner: null,
        lease_expires_at: null,
        budget_entry_id: null,
        created_at: ts,
        updated_at: ts,
        started_at: null,
        ended_at: null,
      });
      const claimed = app.memory.store.claimNextMemoryJob("worker-a", 10_000, ts);
      assert.ok(claimed);
      const firstExp = Date.parse(claimed!.lease_expires_at!);
      const renewedIso = new Date(Date.now() + 60_000).toISOString();
      assert.equal(app.memory.store.renewMemoryJobLease("mj-lease", "worker-a", renewedIso, ts), true);
      assert.equal(app.memory.store.renewMemoryJobLease("mj-lease", "wrong-owner", renewedIso, ts), false);
      const afterRenew = app.memory.store.getMemoryJob("mj-lease");
      assert.ok(Date.parse(afterRenew!.lease_expires_at!) > firstExp, "续租必须延长过期时间");
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("8.7 工具幂等账崩溃恢复：unknown 记录重放被拒且不重复执行副作用", async () => {
    const dir = scratch();
    const detail = await killAtBarrier("slow-turn", dir);
    const app = await createApp(
      { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "idem-token" },
      undefined,
      { missions: { startWorker: false } },
    );
    try {
      const sid = detail["session_id"] as string;
      const row = app.store.db.prepare("SELECT status, args_hash FROM tool_call_log WHERE session_id = ? AND call_id = 'call-1'").get(sid) as {
        status: string;
        args_hash: string;
      };
      assert.equal(row.status, "unknown");

      // 在工具桥里挂一个带副作用的测试工具，验证同号重放（unknown）绝对不执行第二次
      let sideEffects = 0;
      const { createHash } = await import("node:crypto");
      const { ToolBridgeService } = await import("../src/tool-bridge/service.js");
      const { ToolRegistry } = await import("../src/tool-bridge/registry.js");
      const hash = createHash("sha256").update("{}").digest("hex");
      app.store.db.prepare("UPDATE tool_call_log SET args_hash = ?, tool = 'fx_tool' WHERE session_id = ? AND call_id = 'call-1'").run(hash, sid);
      const registry = new ToolRegistry();
      registry.register({
        name: "fx_tool",
        mcp_name: "fx_tool",
        description: "test side effect",
        budget: "none",
        side_effect: true,
        input_schema: { type: "object", properties: {} },
        handler: async () => { sideEffects += 1; return { ok: true }; },
      } as never);
      const bridge = new ToolBridgeService(app.store, { dataDir: dir, memory: () => null, registry });
      const credential = {
        credential_id: "c-idem-87",
        session_id: sid,
        turn_id: detail["turn_id"] as string,
        harness: "mock",
        affiliation: { kind: "normal", team_id: null, mission_id: null, member_id: null, review_run_id: null },
        tools: ["fx_tool"],
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
      } as never;
      await assert.rejects(
        () => bridge.callTool(credential, "fx_tool", { call_id: "call-1" }, "mcp_stdio"),
        /未知|unknown|still running/i,
      );
      assert.equal(sideEffects, 0, "unknown 幂等账重放绝不能再次执行副作用");
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("D10 数据库开门防护", () => {
  it("不是 SQLite 的文件：拒绝开门，原文件一个字节不动", () => {
    const dir = scratch();
    writeFileSync(join(dir, "fault.db"), "这是用户的笔记，不是数据库");
    assert.throws(
      () => openGuardedDatabase({ file: join(dir, "fault.db"), migrationsTable: "schema_migrations", migrations: [{ version: 1, apply: () => undefined }] }),
      (e: unknown) => e instanceof DatabaseOpenError && e.problem === "not_a_database",
    );
    assert.equal(readFileSync(join(dir, "fault.db"), "utf8"), "这是用户的笔记，不是数据库");
  });

  it("故意损坏的页：拒绝开门并点名快照；回退后真能开，坏文件保留", () => {
    const dir = scratch();
    seedV1(dir);
    // 先升级一版拿到迁移快照。
    const upgraded = openGuardedDatabase({
      file: join(dir, "fault.db"), migrationsTable: "schema_migrations",
      migrations: [
        { version: 1, apply: (d) => d.exec("CREATE TABLE keep (id TEXT PRIMARY KEY, note TEXT)") },
        { version: 2, apply: (d) => { for (let i = 0; i < 200; i += 1) d.prepare("INSERT INTO keep VALUES (?, ?)").run(`r${i}`, "x".repeat(500)); } },
      ],
    });
    upgraded.db.close();
    // 真损坏：把数据页中段抹掉。不是 mock，是 SQLite 自己报 malformed。
    const file = join(dir, "fault.db");
    const bytes = readFileSync(file);
    bytes.fill(0x41, Math.floor(bytes.length / 2), Math.floor(bytes.length / 2) + 4096);
    writeFileSync(file, bytes);
    rmSync(`${file}-wal`, { force: true }); rmSync(`${file}-shm`, { force: true });

    let error: DatabaseOpenError | null = null;
    try {
      openGuardedDatabase({ file, migrationsTable: "schema_migrations", migrations: [{ version: 1, apply: () => undefined }, { version: 2, apply: () => undefined }] });
    } catch (e) { error = e as DatabaseOpenError; }
    assert.equal(error?.problem, "corrupt");
    assert.equal(error!.snapshots.length, 1, "错误里要带着退路");

    const result = restoreDatabaseSnapshot(file, error!.snapshots[0]!.name);
    assert.ok(result.replaced && existsSync(result.replaced), "损坏原文件改名保留");
    const reopened = openGuardedDatabase({ file, migrationsTable: "schema_migrations", migrations: [{ version: 1, apply: (d) => d.exec("CREATE TABLE keep (id TEXT PRIMARY KEY, note TEXT)") }] });
    assert.deepEqual((reopened.db.prepare("SELECT id FROM keep").all() as unknown as { id: string }[]).map((r) => r.id), ["precious"]);
    reopened.db.close();
  });

  it("新版程序写的库：旧程序拒绝打开，降级路径写在错误里", () => {
    const dir = scratch();
    seedV1(dir);
    const db = new DatabaseSync(join(dir, "fault.db"));
    db.prepare("INSERT INTO schema_migrations VALUES (99, 't')").run();
    db.close();
    assert.throws(
      () => openGuardedDatabase({ file: join(dir, "fault.db"), migrationsTable: "schema_migrations", migrations: [{ version: 1, apply: () => undefined }] }),
      (e: unknown) => e instanceof DatabaseOpenError && e.problem === "newer_schema" && /restore-snapshot/.test(e.hint),
    );
  });

  it("快照轮转五份；外键孤儿不挡开门但诊断看得见", () => {
    const dir = scratch();
    const file = join(dir, "fault.db");
    const migrations = [1, 2, 3, 4, 5, 6, 7, 8].map((v) => ({
      version: v,
      apply: (d: DatabaseSync) => d.exec(v === 1 ? "CREATE TABLE p (id TEXT PRIMARY KEY); CREATE TABLE c (id TEXT PRIMARY KEY, pid TEXT REFERENCES p(id))" : `CREATE TABLE t${v} (id TEXT)`),
    }));
    for (let upto = 1; upto <= 8; upto += 1) {
      const opened = openGuardedDatabase({ file, migrationsTable: "schema_migrations", migrations: migrations.slice(0, upto), now: () => new Date(Date.now() + upto * 1000) });
      if (upto === 1) { opened.db.exec("PRAGMA foreign_keys = OFF"); opened.db.prepare("INSERT INTO c VALUES ('orphan','ghost')").run(); }
      opened.db.close();
    }
    assert.equal(listDatabaseSnapshots(file).length, 5);
    const inspected = inspectDatabase(file, "schema_migrations");
    assert.equal(inspected["ok"], true, "孤儿不是页级损坏");
    assert.equal((inspected["foreign_key_problems"] as string[]).length, 1);
  });

  it("磁盘满真故障（POSIX RLIMIT_FSIZE）：快照拍不成就不迁移，错误说清", { skip: process.platform === "win32" ? "Windows 没有 RLIMIT_FSIZE；这条在 Linux CI 真跑" : false }, () => {
    const dir = scratch();
    seedV1(dir);
    // 子进程在文件大小上限下升级：VACUUM INTO 真写不完。忽略
    // SIGXFSZ 让它变成写入错误，和磁盘满时 SQLite 看到的同形。
    const script = join(dir, "full.mjs");
    const guard = fileURLToPath(new URL("../src/db-guard.js", import.meta.url));
    writeFileSync(script, `
      process.on("SIGXFSZ", () => {});
      const { openGuardedDatabase } = await import(${JSON.stringify(guard)});
      try {
        openGuardedDatabase({ file: ${JSON.stringify(join(dir, "fault.db"))}, migrationsTable: "schema_migrations",
          migrations: [ { version: 1, apply: () => {} },
            { version: 2, apply: (d) => d.exec("CREATE TABLE big (id TEXT)") } ] });
        console.log(JSON.stringify({ opened: true }));
      } catch (e) { console.log(JSON.stringify({ problem: e.problem, code: e.code })); }
    `);
    // 先把库撑大到上限之上，快照必然超限。
    const db = new DatabaseSync(join(dir, "fault.db"));
    for (let i = 0; i < 400; i += 1) db.prepare("INSERT INTO keep VALUES (?, ?)").run(`r${i}`, "x".repeat(2000));
    db.close();
    const result = spawnSync("sh", ["-c", `ulimit -f 64; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`], { encoding: "utf8", timeout: 30_000 });
    const out = JSON.parse(result.stdout.trim().split("\n").pop()!) as { problem?: string; opened?: boolean };
    assert.equal(out.opened, undefined, `磁盘满还升级成功了：${result.stdout} ${result.stderr}`);
    assert.ok(out.problem === "disk_full" || out.problem === "snapshot_failed", JSON.stringify(out));
    // 没退路就没迁移：版本还停在 1。
    const check = new DatabaseSync(join(dir, "fault.db"), { readOnly: true });
    assert.deepEqual((check.prepare("SELECT version FROM schema_migrations").all() as unknown as { version: number }[]).map((r) => r.version), [1]);
    check.close();
  });

  it("只读库：人话错误，不是英文堆栈", { skip: process.getuid?.() === 0 ? "root 绕过权限位；CI 非 root 真跑" : process.platform === "win32" ? "Windows 只读属性语义不同，Linux CI 真跑" : false }, () => {
    const dir = scratch();
    seedV1(dir);
    chmodSync(join(dir, "fault.db"), 0o444);
    chmodSync(dir, 0o555);
    try {
      assert.throws(
        () => openGuardedDatabase({ file: join(dir, "fault.db"), migrationsTable: "schema_migrations", migrations: [{ version: 1, apply: () => undefined }, { version: 2, apply: (d) => d.exec("CREATE TABLE x (id TEXT)") }] }),
        (e: unknown) => e instanceof DatabaseOpenError && ["read_only", "snapshot_failed", "io_error"].includes(e.problem),
      );
    } finally {
      chmodSync(dir, 0o755);
    }
  });
});
