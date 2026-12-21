/**
 * D10 故障注入的子进程。它跑编译后的产品代码，在确定性屏障处写
 * 一份报到文件然后挂住，父进程看见报到就真 SIGKILL。
 *
 * 为什么不靠 sleep：sleep 猜时序的测试在慢的 Windows CI 上要么
 * 假红、要么根本没杀在窗口里还绿着过去。屏障保证杀的那一刻
 * 事务真没提交、唤醒真认领了没触发完、journal 真写了。
 *
 * 用法：node support-fault-child.js <场景> <数据目录> <屏障文件> [参数]
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const [scenario, dir, barrier, arg] = process.argv.slice(2) as [string, string, string, string?];

function arrive(detail: Record<string, unknown> = {}): never {
  writeFileSync(barrier, JSON.stringify({ scenario, pid: process.pid, ...detail }));
  // 挂住等杀。setInterval 保活事件循环；SIGKILL 没法被拦，
  // 这正是断电的形状——没有清理、没有 finally、没有刷盘机会。
  setInterval(() => undefined, 1000);
  // 同步挂住：有些场景在事务中间（同步代码），回事件循环会让
  // 调用栈继续跑完提交。Atomics.wait 真停住这个线程。
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  throw new Error("unreachable");
}

async function main(): Promise<void> {
  if (scenario === "migration") {
    const { openGuardedDatabase } = await import("../src/db-guard.js");
    openGuardedDatabase({
      file: join(dir, "fault.db"),
      migrationsTable: "schema_migrations",
      migrations: [
        { version: 1, apply: (db) => db.exec("CREATE TABLE keep (id TEXT PRIMARY KEY, note TEXT)") },
        {
          version: 2,
          apply: (db) => {
            db.exec("CREATE TABLE half (id TEXT PRIMARY KEY)");
            db.prepare("INSERT INTO half VALUES ('should-not-survive')").run();
            db.prepare("INSERT INTO keep VALUES ('from-v2', 'x')").run();
          },
        },
      ],
      onMigrationStep: (version) => { if (version === 2) arrive({ version }); },
    });
    return;
  }

  if (scenario === "transaction") {
    const db = new DatabaseSync(join(dir, "fault.db"));
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("BEGIN");
    db.prepare("INSERT INTO keep VALUES ('uncommitted', 'x')").run();
    arrive();
  }

  if (scenario === "slow-turn") {
    const { createApp } = await import("../src/app.js");
    const app = await createApp({
      ...process.env,
      NEXUSCORE_DATA_DIR: dir,
      NEXUSCORE_PORT: "0",
      NEXUSCORE_AUTH_TOKEN: "fault-token",
    });
    const address = app.server.app.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;
    const call = async (method: string, path: string, body?: unknown) =>
      (await (await fetch(`${base}${path}`, {
        method,
        headers: { authorization: "Bearer fault-token", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })).json()) as Record<string, never>;
    const created = await call("POST", "/api/v1/sessions", { harness: "mock", title: "故障" }) as unknown as { session: { id: string } };
    const sent = await call("POST", `/api/v1/sessions/${created.session.id}/messages`, { text: "慢 [slow]" }) as unknown as { turn_id: string };
    // 工具幂等账留一条 running：模拟副作用执行中途。走真表真形状。
    const store = (app as unknown as { store: { db: DatabaseSync } }).store;
    store.db.prepare(
      "INSERT INTO tool_call_log (session_id, tool, call_id, args_hash, status, created_at) VALUES (?,?,?,?, 'running', ?)",
    ).run(created.session.id, "write_file", "call-1", "hash", new Date().toISOString());
    arrive({ session_id: created.session.id, turn_id: sent.turn_id });
  }

  if (scenario === "wake") {
    const { Store } = await import("../src/db.js");
    const { WakeService } = await import("../src/scheduling/wakes.js");
    const store = new Store(dir);
    const wakes = new WakeService(store, {
      // 认领已经落账，模型轮次还没发完——旧代码正是在这里会重复发。
      postMessage: async () => { arrive(); },
    });
    store.db.prepare("INSERT INTO sessions (id,title,harness,status,adapter_protocol_version,created_at,updated_at) VALUES ('s1','t','mock','idle',1,'t','t')").run();
    const wake = wakes.create({
      owner_kind: "session", owner_id: "s1", kind: "interval", interval_seconds: 3600,
      prompt: "醒", reason: "故障注入", user_request: "每小时叫我",
    });
    // 把它拨到到期。
    store.db.prepare("UPDATE wake_schedules SET next_wake_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), wake.id);
    writeFileSync(join(dir, "wake-id"), wake.id);
    await wakes.tick();
    return;
  }

  if (scenario === "emergency") {
    const { Store } = await import("../src/db.js");
    const { EmergencyStop } = await import("../src/security/emergency-stop.js");
    const store = new Store(dir);
    const stop = new EmergencyStop(store);
    await stop.engage({ by: "owner", reason: "故障注入", cancelAll: async () => ({ cancelled: [], failed: [] }) });
    arrive();
  }

  if (scenario === "restore") {
    const { Store } = await import("../src/db.js");
    const { BackupCenter } = await import("../src/backup/service.js");
    const store = new Store(dir);
    const { CredentialService } = await import("../src/credentials/service.js");
    const credentials = new CredentialService(store, dir, { backend: "passphrase_vault" });
    credentials.unlock("fault-vault-passphrase");
    const center = new BackupCenter(store, {
      dataDir: dir, credentials,
      homeDir: join(dir, "home"),
      onRestoreStep: (phase) => { if (phase === "files_applied") arrive({ phase }); },
    });
    await center.createRestoreJob(arg!, { confirm: true });
    // 恢复是 microtask 跑的；挂住事件循环等它走到屏障。
    setInterval(() => undefined, 1000);
    return;
  }

  if (scenario === "mission-lease") {
    const { Store } = await import("../src/db.js");
    const store = new Store(dir);
    const ts = new Date().toISOString();
    store.db.prepare(
      "INSERT INTO missions (id, owner_id, title, status, current_version, contract_json, created_at, updated_at) VALUES ('m-lease', 'owner', 'lease test', 'ready', 1, '{}', ?, ?)",
    ).run(ts, ts);
    store.db.prepare(
      "INSERT INTO mission_cycles (id, mission_id, cycle_no, trigger_kind, status, lease_owner, lease_expires_at, started_at, created_at) VALUES ('c-lease', 'm-lease', 1, 'manual', 'running', 'dead-worker', ?, ?, ?)",
    ).run(new Date(Date.now() - 5000).toISOString(), ts, ts);
    arrive({ mission_id: "m-lease", cycle_id: "c-lease" });
  }

  if (scenario === "wake-freeze-pause") {
    const { Store } = await import("../src/db.js");
    const { WakeService } = await import("../src/scheduling/wakes.js");
    const store = new Store(dir);
    const wakes = new WakeService(store, { postMessage: async () => { throw new Error("should not fire while paused"); } });
    store.db.prepare("INSERT INTO sessions (id,title,harness,status,adapter_protocol_version,created_at,updated_at) VALUES ('s-wf','t','mock','idle',1,'t','t')").run();
    const wake = wakes.create({
      owner_kind: "session", owner_id: "s-wf", kind: "once",
      at: new Date(Date.now() - 3000).toISOString(),
      prompt: "freeze-me", user_request: "冻结测试",
    });
    wakes.patch(wake.id, { status: "paused" });
    writeFileSync(join(dir, "wake-freeze-id"), wake.id);
    arrive({ wake_id: wake.id });
  }

  throw new Error(`unknown scenario ${scenario}`);
}

void main().catch((error: unknown) => {
  writeFileSync(`${barrier}.error`, error instanceof Error ? `${error.message}\n${error.stack}` : String(error));
  process.exit(1);
});
