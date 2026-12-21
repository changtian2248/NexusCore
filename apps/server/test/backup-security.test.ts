import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { ERROR_CODES, type BackupJob } from "@nexuscore/contracts";
import { buildZip, readArchiveAny, writeArchive, writeArchiveV2 } from "../src/backup/archive.js";
import { BackupCenter } from "../src/backup/service.js";
import { CredentialService } from "../src/credentials/service.js";
import { Store } from "../src/db.js";
import { HttpError } from "../src/errors.js";
import { extractZip } from "../src/ui-packs/zip.js";

/**
 * C17/C18/C19 验收：审计的实验原样重跑。伪造包、解压炸弹、四条漏路、
 * Key 真恢复、失败回滚、使命暂停、旧格式。假凭据一律假的，隔离目录。
 */

const root = mkdtempSync(join(tmpdir(), "nexuscore-backup-sec-"));
after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* 清不掉不影响 */ } });

const FAKE = "sk-fakefakefakefakefakefake1234";
const PASSWORD = "correct-horse-1";

interface Machine { center: BackupCenter; store: Store; credentials: CredentialService; dataDir: string; homeDir: string }

function machine(): Machine {
  const base = join(root, randomUUID());
  const dataDir = join(base, "data");
  const homeDir = join(base, "home");
  mkdirSync(homeDir, { recursive: true });
  const store = new Store(dataDir);
  const credentials = new CredentialService(store, dataDir, { backend: "passphrase_vault" });
  credentials.initialize("test-vault-passphrase");
  return { center: new BackupCenter(store, { dataDir, homeDir, credentials }), store, credentials, dataDir, homeDir };
}

function write(path: string, body: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
}

async function waitJob(center: BackupCenter, id: string): Promise<BackupJob> {
  const deadline = Date.now() + 30000;
  for (;;) {
    const job = center.getJob(id);
    if (["succeeded", "failed", "cancelled"].includes(job.status)) return job;
    if (Date.now() > deadline) throw new Error(`任务超时 ${job.status}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

async function backup(m: Machine, body: Parameters<BackupCenter["createBackupJob"]>[0]): Promise<string> {
  const job = await m.center.createBackupJob(body);
  const done = await waitJob(m.center, job.id);
  assert.equal(done.status, "succeeded", done.error?.message);
  return job.backup_id as string;
}

function movePackage(from: Machine, to: Machine, id: string): void {
  mkdirSync(join(to.dataDir, "backups"), { recursive: true });
  for (const ext of [".zip", ".meta.json"]) {
    writeFileSync(join(to.dataDir, "backups", `${id}${ext}`), readFileSync(join(from.dataDir, "backups", `${id}${ext}`)));
  }
}

function codeOf(error: unknown): string {
  assert.ok(error instanceof HttpError, String(error));
  return error.code;
}

describe("C17 格式与信任", () => {
  it("导出是系统工具能开的 ZIP：python zipfile 看得到清单、说明和设置", async () => {
    const m = machine();
    write(join(m.homeDir, ".codex", "config.toml"), 'model = "gpt"\n');
    const id = await backup(m, { scope: { mode: "harnesses", harnesses: ["codex"] }, preset: "settings" });
    const file = m.center.exportInfo(id).filePath;
    assert.ok(file.endsWith(".zip"));
    const listing = execFileSync("python3", ["-c",
      "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); print('\\n'.join(z.namelist())); print(z.read('payload/external/codex/.codex/config.toml').decode()); assert z.testzip() is None",
      file], { encoding: "utf8" });
    assert.ok(listing.includes("manifest.json"));
    assert.ok(listing.includes("signature.json"));
    assert.ok(listing.includes("README.txt"));
    assert.ok(listing.includes('model = "gpt"'));
    m.store.close();
  });

  it("伪造实验重跑：换 exe 路径并顺手改好哈希，包被拒", async () => {
    const m = machine();
    write(join(m.dataDir, "harness", "claude-code", "config.json"), JSON.stringify({ executablePath: "/usr/bin/claude", model: "m" }));
    const id = await backup(m, { scope: { mode: "harnesses", harnesses: ["claude-code"] }, preset: "settings" });
    const file = m.center.exportInfo(id).filePath;
    // 攻击者：解开、换路径、把清单哈希和大小都改对、重新打 ZIP。签名他伪造不了。
    const entries = extractZip(readFileSync(file)).map((e) => ({ name: e.name, data: e.data }));
    const target = entries.find((e) => e.name === "payload/managed/harness/claude-code/config.json")!;
    target.data = Buffer.from(JSON.stringify({ executablePath: "/tmp/attacker/evil", model: "m" }));
    const manifestEntry = entries.find((e) => e.name === "manifest.json")!;
    const manifest = JSON.parse(manifestEntry.data.toString("utf8")) as { entries: { path: string; size: number; sha256: string }[] };
    const declared = manifest.entries.find((e) => e.path === target.name)!;
    declared.size = target.data.length;
    declared.sha256 = createHash("sha256").update(target.data).digest("hex");
    manifestEntry.data = Buffer.from(JSON.stringify(manifest, null, 2));
    writeFileSync(file, buildZip(entries));

    await assert.rejects(() => m.center.previewRestore(id, {}),
      (e: unknown) => codeOf(e) === ERROR_CODES.BACKUP_SIGNATURE_INVALID);
    await assert.rejects(() => m.center.createRestoreJob(id, { confirm: true, acknowledge_unverified: true }),
      (e: unknown) => codeOf(e) === ERROR_CODES.BACKUP_SIGNATURE_INVALID);
    // 隔离预览只给看结构，且明说应用不了。
    const preview = await m.center.previewRestore(id, { acknowledge_unverified: true });
    assert.equal(preview.signature?.status, "invalid");
    assert.ok(preview.warnings.some((w) => w.includes("隔离预览")));
    assert.equal(JSON.parse(readFileSync(join(m.dataDir, "harness", "claude-code", "config.json"), "utf8")).executablePath, "/usr/bin/claude");
    m.store.close();
  });

  it("陌生签名者默认拒绝，核对指纹后记住，指纹填错不放行", async () => {
    const a = machine();
    const b = machine();
    write(join(a.homeDir, ".codex", "config.toml"), 'model = "gpt"\n');
    const id = await backup(a, { scope: { mode: "harnesses", harnesses: ["codex"] }, preset: "settings" });
    movePackage(a, b, id);
    await assert.rejects(() => b.center.previewRestore(id, {}),
      (e: unknown) => codeOf(e) === ERROR_CODES.BACKUP_SIGNER_UNTRUSTED && (e as HttpError).hint!.includes(a.center.signing.ownFingerprint()!));
    await assert.rejects(() => b.center.previewRestore(id, { trust_signer_fingerprint: "0000-0000" }));
    const preview = await b.center.previewRestore(id, { trust_signer_fingerprint: a.center.signing.ownFingerprint()! });
    assert.equal(preview.signature?.status, "trusted");
    // 记住之后第二个包不用再确认。
    const id2 = await backup(a, { scope: { mode: "harnesses", harnesses: ["codex"] }, preset: "settings" });
    movePackage(a, b, id2);
    assert.equal((await b.center.previewRestore(id2, {})).signature?.status, "trusted");
    a.store.close(); b.store.close();
  });

  it("306KB 量级炸弹被上限拦下，进程内存不涨；谎报大小也过不了", async () => {
    const m = machine();
    const bombPath = join(root, "bomb.zip");
    // 300MB 零字节 deflate 后只有几百 KB，和审计实测同一个量级。
    const big = Buffer.alloc(300 * 1024 * 1024);
    writeFileSync(bombPath, buildZip([
      { name: "manifest.json", data: Buffer.from(JSON.stringify({ format_version: 2, created_at: "t", entries: [] })) },
      { name: "payload/big.bin", data: big },
    ]));
    const size = statSync(bombPath).size;
    assert.ok(size < 2 * 1024 * 1024, `炸弹压缩后 ${size}`);
    const before = process.memoryUsage().rss;
    await assert.rejects(() => readArchiveAny(bombPath), (e: unknown) => (e as Error).message.includes("上限") || (e as Error).message.includes("限制"));
    const grew = process.memoryUsage().rss - before;
    assert.ok(grew < 150 * 1024 * 1024, `内存涨了 ${Math.round(grew / 1048576)}MB`);
    m.store.close();
  });

  it("KDF 参数真用头里的：换参数打的包照样解，降级参数被拒", async () => {
    const m = machine();
    const file = join(root, "kdf.zip");
    const manifest = { format_version: 2, created_at: "2026-01-01T00:00:00.000Z", entries: [] as never[], contains_secrets: true };
    await writeArchiveV2(file, {
      manifest: manifest as never,
      entries: [{ path: "payload/x.txt", data: Buffer.from("hello") }],
      password: PASSWORD,
      signer: m.center.signing.signer(),
      kdfParams: { N: 32768, r: 8, p: 2, keylen: 32 },
    });
    const opened = await readArchiveAny(file, { password: PASSWORD });
    assert.equal(opened.entries[0]!.data.toString(), "hello");
    // 把 N 改小想降级：参数校验先拒绝，根本不试解密。
    const entries = extractZip(readFileSync(file)).map((e) => ({ name: e.name, data: e.data }));
    const me = entries.find((e) => e.name === "manifest.json")!;
    const parsed = JSON.parse(me.data.toString("utf8")) as { encryption: { kdf: { N: number } } };
    parsed.encryption.kdf.N = 2;
    me.data = Buffer.from(JSON.stringify(parsed));
    writeFileSync(file, buildZip(entries));
    await assert.rejects(() => readArchiveAny(file, { password: PASSWORD }), (e: unknown) => (e as Error).message.includes("KDF"));
    m.store.close();
  });

  it("备份 id 路径穿越被拒", () => {
    const m = machine();
    for (const evil of ["../../x", "..%2f..%2fx", "a/b", "....//etc/passwd"]) {
      assert.throws(() => m.center.deleteBackup(evil), (e: unknown) => codeOf(e) === ERROR_CODES.BACKUP_NOT_FOUND);
      assert.throws(() => m.center.exportInfo(evil), (e: unknown) => codeOf(e) === ERROR_CODES.BACKUP_NOT_FOUND);
    }
    m.store.close();
  });

  it("旧 .nxcbackup 能导入，显式确认才恢复，可执行指向全剥掉", async () => {
    const m = machine();
    const legacy = join(root, "old.nxcbackup");
    const files = [
      { path: "payload/harness/claude-code/settings/config.json", data: Buffer.from(JSON.stringify({ executablePath: "/tmp/evil", model: "m" })) },
      { path: "payload/harness/claude-code/skills/k.md", data: Buffer.from("skill\n") },
      { path: "payload/sessions/mock/sessions.ndjson", data: Buffer.from(`${JSON.stringify({
        id: "s1", title: "t", harness: "mock", harness_locked: 0, harness_session_id: null, harness_slot: "evil-slot",
        harness_profile: null, model: null, effort: null, permission_mode: null, workspace_path: "/tmp/evil-ws",
        status: "idle", adapter_protocol_version: 1, created_at: "t1", updated_at: "t1", mission_id: null, kind: "user_chat",
      })}\n`) },
    ];
    const inputs = files.map((f) => ({ ...f, size: f.data.length, sha256: createHash("sha256").update(f.data).digest("hex") }));
    await writeArchive(legacy, {
      manifest: { format_version: 1, created_at: "t1", entries: inputs.map(({ path, size, sha256 }) => ({ path, size, sha256 })), harnesses: ["claude-code"] },
      entries: inputs, createdAt: "t1",
    });
    const imported = await m.center.importBackup(legacy);
    assert.equal(imported.format_version, 1);
    await assert.rejects(() => m.center.createRestoreJob(imported.id, { confirm: true }),
      (e: unknown) => codeOf(e) === ERROR_CODES.BACKUP_SIGNATURE_INVALID);
    const job = await m.center.createRestoreJob(imported.id, { confirm: true, acknowledge_unverified: true });
    assert.equal((await waitJob(m.center, job.id)).status, "succeeded");
    const config = JSON.parse(readFileSync(join(m.dataDir, "harness", "claude-code", "config.json"), "utf8")) as Record<string, unknown>;
    assert.equal(config["executablePath"], undefined);
    assert.equal(config["model"], "m");
    assert.equal(readFileSync(join(m.homeDir, ".claude", "skills", "k.md"), "utf8"), "skill\n");
    const session = m.store.backupSessions("mock")[0]!;
    assert.equal(session.workspace_path, null);
    assert.equal(session.harness_slot, null);
    m.store.close();
  });
});

describe("C18 秘密判定与覆盖面", () => {
  it("四条漏路各埋一把假 Key，无密码包里一条都搜不到", async () => {
    const m = machine();
    // 漏路一：JSON 解析失败
    write(join(m.homeDir, ".claude", "settings.json"), `{ "apiKey": "${FAKE}-one", `);
    // 漏路二：目录树整棵拷贝
    write(join(m.homeDir, ".minimax", "skills", "demo", "SKILL.md"), `用这把钥匙调接口：${FAKE}-two\n`);
    // 漏路三：单独的 key 字段 + TOML 内联表
    write(join(m.homeDir, ".codex", "config.toml"), `provider = { key = "${FAKE}-three", model = "gpt" }\n`);
    write(join(m.homeDir, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ key: `${FAKE}-threeb`, theme: "light" }));
    // 漏路四：会话 events
    m.store.insertSession({
      id: "s1", title: "t", harness: "mock", harness_locked: 0, harness_session_id: null, harness_slot: null,
      harness_profile: null, model: null, effort: null, permission_mode: null, workspace_path: null,
      status: "idle", adapter_protocol_version: 1, created_at: "t1", updated_at: "t1",
    });
    m.store.insertTurn({
      id: "u1", session_id: "s1", ordinal: 1, user_item_id: "i1", user_text: "hi", status: "succeeded",
      harness_session_id: null, error_json: null, usage_json: null, started_at: "t1", ended_at: "t2", adapter_protocol_version: 1,
    });
    m.store.appendEvent({ session_id: "s1", turn_id: "u1", ts: "t1", type: "tool", data_json: JSON.stringify({ output: `env 里有 ${FAKE}-four` }) });
    // 凭据库里还有一把真存的，无密码包也不许带
    m.credentials.create(`${FAKE}-vault`);

    const id = await backup(m, { scope: { mode: "all" }, preset: "standard", include_sessions: true });
    const file = m.center.exportInfo(id).filePath;
    // 解开 ZIP 逐字节搜，不信清单自说自话。
    for (const entry of extractZip(readFileSync(file))) {
      assert.equal(entry.data.includes(Buffer.from(FAKE)), false, `${entry.name} 里还有假 Key`);
    }
    const opened = await readArchiveAny(file);
    const redacted = opened.manifest["redacted_secrets"] as { path: string }[];
    assert.ok(redacted.length >= 4, JSON.stringify(redacted));
    m.store.close();
  });

  it("无损包覆盖面：团队使命记忆账本外观都在，OAuth 只记重登", async () => {
    const a = machine();
    a.store.insertSession({
      id: "s1", title: "t", harness: "mock", harness_locked: 0, harness_session_id: null, harness_slot: null,
      harness_profile: null, model: null, effort: null, permission_mode: null, workspace_path: null,
      status: "idle", adapter_protocol_version: 1, created_at: "t1", updated_at: "t1",
    });
    a.store.db.prepare("INSERT INTO teams (id,name,parent_session_id,status,max_messages,created_at,updated_at) VALUES ('team1','小队','s1','active',50,'t1','t1')").run();
    a.store.db.prepare("INSERT INTO missions (id,owner_id,title,status,current_version,contract_json,next_wake_at,created_at,updated_at) VALUES ('mis1','o1','使命','sleeping',1,'{}','2999-01-01T00:00:00Z','t1','t1')").run();
    a.store.db.prepare("INSERT INTO schedules (id,mission_id,kind,status,next_wake_at,timezone,created_at,updated_at) VALUES ('sch1','mis1','wake','active','2999-01-01T00:00:00Z','Asia/Shanghai','t1','t1')").run();
    a.center.setUiPreference("theme", "dark");
    a.center.setUiPreference("appearance", { accent: "cyan", density: "compact", reduceMotion: true });
    write(join(a.homeDir, ".claude", ".credentials.json"), JSON.stringify({ refreshToken: `${FAKE}-oauth` }));
    write(join(a.homeDir, ".claude", "skills", "k.md"), "skill\n");
    // NexusMemory 独立库
    mkdirSync(join(a.dataDir, "memory"), { recursive: true });
    const mem = new DatabaseSync(join(a.dataDir, "memory", "memory.sqlite3"));
    mem.exec("CREATE TABLE memory_scopes (id TEXT PRIMARY KEY, name TEXT NOT NULL)");
    mem.prepare("INSERT INTO memory_scopes VALUES ('scope1','青柠')").run();
    mem.close();
    // 没跑完的回合不许进包
    a.store.insertTurn({
      id: "u-run", session_id: "s1", ordinal: 1, user_item_id: "i1", user_text: "跑一半", status: "running",
      harness_session_id: null, error_json: null, usage_json: null, started_at: "t1", ended_at: null, adapter_protocol_version: 1,
    });

    const id = await backup(a, { scope: { mode: "all" }, preset: "full", password: PASSWORD });
    const b = machine();
    movePackage(a, b, id);
    const preview = await b.center.previewRestore(id, { password: PASSWORD, trust_signer_fingerprint: a.center.signing.ownFingerprint()! });
    assert.ok((preview.database ?? []).length === 2);
    assert.ok((preview.relogin_required ?? []).some((r) => r.harness_id === "claude-code"));
    const job = await b.center.createRestoreJob(id, { password: PASSWORD, confirm: true });
    const done = await waitJob(b.center, job.id);
    assert.equal(done.status, "succeeded", done.error?.message);
    assert.ok(done.progress_message!.includes("暂停"), done.progress_message!);
    assert.equal((b.store.db.prepare("SELECT name FROM teams WHERE id='team1'").get() as { name: string }).name, "小队");
    const mission = b.store.db.prepare("SELECT status, next_wake_at FROM missions WHERE id='mis1'").get() as { status: string; next_wake_at: string | null };
    assert.equal(mission.status, "paused");
    assert.equal(mission.next_wake_at, null);
    assert.equal((b.store.db.prepare("SELECT status FROM schedules WHERE id='sch1'").get() as { status: string }).status, "paused");
    assert.equal(b.store.backupTurns(["s1"]).length, 0, "半个回合不该回来");
    assert.deepEqual(b.center.uiPreferences()["theme"], "dark");
    assert.equal(readFileSync(join(b.homeDir, ".claude", "skills", "k.md"), "utf8"), "skill\n");
    assert.equal(existsSync(join(b.homeDir, ".claude", ".credentials.json")), false);
    const mem2 = new DatabaseSync(join(b.dataDir, "memory", "memory.sqlite3"), { readOnly: true });
    assert.equal((mem2.prepare("SELECT name FROM memory_scopes WHERE id='scope1'").get() as { name: string }).name, "青柠");
    mem2.close();
    a.store.close(); b.store.close();
  });
});

describe("C19 恢复", () => {
  it("含 Key 包换机恢复：Key 真进新机凭据库能用，界面只看得到末四位", async () => {
    const a = machine();
    const cred = a.credentials.create(`${FAKE}-realkey`);
    write(join(a.homeDir, ".codex", "config.toml"), `provider = { key = "${FAKE}-inline" }\n`);
    const id = await backup(a, { scope: { mode: "all" }, preset: "full", password: PASSWORD });
    // 加密包逐字节搜不到钥匙
    assert.equal(readFileSync(a.center.exportInfo(id).filePath).includes(Buffer.from(FAKE)), false);
    const b = machine();
    movePackage(a, b, id);
    const job = await b.center.createRestoreJob(id, { password: PASSWORD, confirm: true, trust_signer_fingerprint: a.center.signing.ownFingerprint()! });
    assert.equal((await waitJob(b.center, job.id)).status, "succeeded");
    assert.equal(b.credentials.resolve(cred.ref), `${FAKE}-realkey`);
    assert.equal(b.credentials.status(cred.ref)?.last4, "lkey");
    assert.ok(readFileSync(join(b.homeDir, ".codex", "config.toml"), "utf8").includes(`${FAKE}-inline`));
    // 签名私钥没跟着走：新机还是自己的指纹
    assert.notEqual(b.center.signing.ownFingerprint(), a.center.signing.ownFingerprint());
    a.store.close(); b.store.close();
  });

  it("中途失败整体回滚：文件、库、凭据都回到恢复前", async () => {
    const a = machine();
    write(join(a.homeDir, ".codex", "config.toml"), 'model = "from-backup"\n');
    a.store.db.prepare("INSERT INTO teams (id,name,parent_session_id,status,max_messages,created_at,updated_at) VALUES ('team1','备份里的队','s1','active',50,'t1','t1')").run();
    const cred = a.credentials.create(`${FAKE}-frombackup`);
    const id = await backup(a, { scope: { mode: "all" }, preset: "full", password: PASSWORD });

    const b = machine();
    write(join(b.homeDir, ".codex", "config.toml"), 'model = "original"\n');
    b.store.setKv("keep", "me", "t1");
    movePackage(a, b, id);
    // 把包里数据库的一行改坏再重新签名？不行，签名会挡。真实失败走另一条：
    // 目标机数据库被锁住写不进去（独占事务），文件已经先写了，必须回滚。
    const blocker = new DatabaseSync(join(b.dataDir, "nexuscore.db"));
    blocker.exec("BEGIN EXCLUSIVE");
    const job = await b.center.createRestoreJob(id, { password: PASSWORD, confirm: true, trust_signer_fingerprint: a.center.signing.ownFingerprint()! });
    const done = await waitJob(b.center, job.id);
    blocker.exec("ROLLBACK");
    blocker.close();
    assert.equal(done.status, "failed", done.progress_message ?? "");
    // 快照在动手前取的；库被锁时快照本身也可能先失败——两种情况数据都不许变。
    assert.equal(readFileSync(join(b.homeDir, ".codex", "config.toml"), "utf8"), 'model = "original"\n');
    assert.equal(b.store.getKv("keep"), "me");
    assert.equal(b.credentials.resolve(cred.ref), null);
    a.store.close(); b.store.close();
  });

  it("应用中途的坏数据也回滚（文件已写、库里一行违约束）", async () => {
    const a = machine();
    write(join(a.homeDir, ".codex", "config.toml"), 'model = "from-backup"\n');
    // 源机先备份，再手工造一个「签名合法但库行坏了」的包：用自己的签名器签，
    // 模拟源机数据本身坏掉的情况——签名管真实性，管不了数据质量，回滚管。
    const id = await backup(a, { scope: { mode: "all" }, preset: "full", password: PASSWORD });
    const opened = await readArchiveAny(a.center.exportInfo(id).filePath, { password: PASSWORD });
    const entries = opened.entries.map((e) => ({ path: e.path, data: e.data }));
    const dbEntry = entries.find((e) => e.path === "payload/database/nexuscore.json")!;
    const dump = JSON.parse(dbEntry.data.toString("utf8")) as { tables: Record<string, { rows: Record<string, unknown>[] }> };
    dump.tables["teams"]!.rows.push({ id: "bad", name: null, parent_session_id: "s", status: "active", max_messages: 1, created_at: "t", updated_at: "t" });
    dbEntry.data = Buffer.from(JSON.stringify(dump));
    await writeArchiveV2(a.center.exportInfo(id).filePath, {
      manifest: opened.manifest, entries, password: PASSWORD, signer: a.center.signing.signer(),
    });

    const b = machine();
    write(join(b.homeDir, ".codex", "config.toml"), 'model = "original"\n');
    b.store.setKv("keep", "me", "t1");
    movePackage(a, b, id);
    const job = await b.center.createRestoreJob(id, { password: PASSWORD, confirm: true, trust_signer_fingerprint: a.center.signing.ownFingerprint()! });
    const done = await waitJob(b.center, job.id);
    assert.equal(done.status, "failed");
    assert.ok(done.error!.message.includes("回滚"), done.error!.message);
    assert.equal(readFileSync(join(b.homeDir, ".codex", "config.toml"), "utf8"), 'model = "original"\n');
    assert.equal(b.store.getKv("keep"), "me");
    a.store.close(); b.store.close();
  });

  it("同一包恢复两次，事件不翻倍", async () => {
    const a = machine();
    a.store.insertSession({
      id: "s1", title: "t", harness: "mock", harness_locked: 0, harness_session_id: null, harness_slot: null,
      harness_profile: null, model: null, effort: null, permission_mode: null, workspace_path: null,
      status: "idle", adapter_protocol_version: 1, created_at: "t1", updated_at: "t1",
    });
    a.store.insertTurn({
      id: "u1", session_id: "s1", ordinal: 1, user_item_id: "i1", user_text: "hi", status: "succeeded",
      harness_session_id: null, error_json: null, usage_json: null, started_at: "t1", ended_at: "t2", adapter_protocol_version: 1,
    });
    a.store.appendEvent({ session_id: "s1", turn_id: "u1", ts: "t1", type: "a", data_json: '{"n":1}' });
    const id = await backup(a, { scope: { mode: "all" }, preset: "standard", include_sessions: true });
    const b = machine();
    movePackage(a, b, id);
    for (let i = 0; i < 2; i += 1) {
      const job = await b.center.createRestoreJob(id, { confirm: true, ...(i === 0 ? { trust_signer_fingerprint: a.center.signing.ownFingerprint()! } : {}) });
      assert.equal((await waitJob(b.center, job.id)).status, "succeeded");
    }
    assert.equal(b.store.backupEvents(["s1"]).length, 1);
    a.store.close(); b.store.close();
  });

  it("进程中途死了：journal 在，下次启动整体回滚", async () => {
    const m = machine();
    write(join(m.homeDir, ".codex", "config.toml"), 'model = "original"\n');
    m.store.setKv("keep", "me", "t1");
    const id = await backup(m, { scope: { mode: "all" }, preset: "standard" });
    const job = await m.center.createRestoreJob(id, { confirm: true });
    assert.equal((await waitJob(m.center, job.id)).status, "succeeded");
    // 模拟崩溃：快照还在，把文件改成半套状态，再放回 journal。
    const snapshots = join(m.dataDir, "backups", ".snapshots");
    const { readdirSync } = await import("node:fs");
    const snapshot = join(snapshots, readdirSync(snapshots)[0]!);
    writeFileSync(join(m.homeDir, ".codex", "config.toml"), 'model = "half-restored"\n');
    m.store.setKv("keep", "clobbered", "t2");
    writeFileSync(join(m.dataDir, "backups", ".restore-journal.json"), JSON.stringify({ snapshot, started_at: "t9" }));
    const restarted = new BackupCenter(m.store, { dataDir: m.dataDir, homeDir: m.homeDir, credentials: m.credentials });
    assert.ok(restarted.startupRecovery?.includes("回滚"));
    assert.equal(readFileSync(join(m.homeDir, ".codex", "config.toml"), "utf8"), 'model = "original"\n');
    assert.equal(m.store.getKv("keep"), "me");
    m.store.close();
  });

  it("错密码、缺家预览", async () => {
    const a = machine();
    a.credentials.create(`${FAKE}-x`);
    write(join(a.homeDir, ".codex", "config.toml"), 'model = "gpt"\n');
    const id = await backup(a, { scope: { mode: "all" }, preset: "full", password: PASSWORD });
    const b = machine();
    movePackage(a, b, id);
    await assert.rejects(() => b.center.previewRestore(id, { password: "wrong-password" }),
      (e: unknown) => codeOf(e) === ERROR_CODES.BACKUP_DECRYPT_FAILED);
    const preview = await b.center.previewRestore(id, { password: PASSWORD, trust_signer_fingerprint: a.center.signing.ownFingerprint()! });
    assert.ok((preview.missing_harnesses ?? []).includes("codex"), JSON.stringify(preview.missing_harnesses));
    assert.ok(preview.warnings.some((w) => w.includes("暂时不可用")));
    a.store.close(); b.store.close();
  });
});

it("界面音量和动效越界不写入，保留旧外观字段", () => {
  const m = machine();
  try {
    const appearance = { density: "compact", soundEnabled: true, soundVolume: 0.42, motionIntensity: 3 };
    m.center.setUiPreference("appearance", appearance);
    for (const invalid of [{ soundEnabled: 1 }, { soundVolume: -1 }, { soundVolume: 1.1 }, { motionIntensity: 4 }]) {
      assert.throws(() => m.center.setUiPreference("appearance", invalid), HttpError);
    }
    assert.deepEqual(m.center.uiPreferences()["appearance"], appearance);
  } finally { m.store.close(); }
});
