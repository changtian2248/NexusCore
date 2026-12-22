import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES, type BackupJob } from "@nexuscore/contracts";
import { readArchiveAny as readArchive, readAnyHeader, writeArchive } from "../src/backup/archive.js";
import { BackupCenter } from "../src/backup/service.js";
import { CredentialService } from "../src/credentials/service.js";
import { Store, type SessionRow, type TurnRow } from "../src/db.js";
import { HttpError } from "../src/errors.js";

const root = mkdtempSync(join(tmpdir(), "nexuscore-backup-svc-"));
after(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // 临时目录清不掉不影响结果。
  }
});

const SECRET = "sk-test-secret-value-88421";
const PASSWORD = "correct-horse-1";

function scratch(): { dataDir: string; homeDir: string } {
  const base = join(root, randomUUID());
  return { dataDir: join(base, "data"), homeDir: join(base, "home") };
}

function center(dirs = scratch(), now?: () => string): { center: BackupCenter; store: Store; dataDir: string; homeDir: string } {
  const store = new Store(dirs.dataDir);
  const credentials = new CredentialService(store, dirs.dataDir, { backend: "passphrase_vault" });
  credentials.initialize("test-vault-passphrase");
  const deps = { dataDir: dirs.dataDir, homeDir: dirs.homeDir, credentials, ...(now !== undefined ? { now } : {}) };
  return { center: new BackupCenter(store, deps), store, ...dirs };
}

function seedHome(homeDir: string): void {
  const cc = join(homeDir, ".claude", "cc-haha");
  mkdirSync(cc, { recursive: true });
  writeFileSync(join(cc, "providers.json"), JSON.stringify({ name: "p", apiKey: SECRET }));
  const minimax = join(homeDir, ".minimax");
  mkdirSync(minimax, { recursive: true });
  writeFileSync(join(minimax, "config.yaml"), `model: x\napiKey: ${SECRET}\n`);
}

function sessionRow(id: string, harness = "mock"): SessionRow {
  return {
    id, title: "t", harness, harness_locked: 0, harness_session_id: null, harness_slot: null,
    harness_profile: null, model: null, effort: null, permission_mode: null, workspace_path: null,
    status: "idle", adapter_protocol_version: 1, created_at: "t1", updated_at: "t1",
  };
}

function turnRow(id: string, sessionId: string): TurnRow {
  return {
    id, session_id: sessionId, ordinal: 1, user_item_id: "i1", user_text: "hi", status: "succeeded",
    harness_session_id: null, error_json: null, usage_json: null, started_at: "t1", ended_at: "t2",
    adapter_protocol_version: 1,
  };
}

function seedSession(store: Store, id = "s1"): void {
  store.insertSession(sessionRow(id));
  store.insertTurn(turnRow("u1", id));
  store.appendEvent({ session_id: id, turn_id: "u1", ts: "t1", type: "a", data_json: '{"n":1}' });
  store.appendEvent({ session_id: id, turn_id: "u1", ts: "t2", type: "b", data_json: '{"n":2}' });
}

async function waitJob(center: BackupCenter, id: string): Promise<BackupJob> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const job = center.getJob(id);
    if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") return job;
    if (Date.now() > deadline) throw new Error(`任务超时: ${job.status}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function codeOf(error: unknown): string {
  assert.ok(error instanceof HttpError);
  return error.code;
}

/** 直接打包一份未加密归档，放进 dataDir/backups 供 createRestoreJob 使用。 */
async function plantArchive(
  dataDir: string,
  files: { path: string; data: Buffer }[],
): Promise<string> {
  const id = randomUUID();
  const dir = join(dataDir, "backups");
  mkdirSync(dir, { recursive: true });
  const inputs = files.map((file) => ({
    path: file.path,
    data: file.data,
    size: file.data.length,
    sha256: createHash("sha256").update(file.data).digest("hex"),
  }));
  await writeArchive(join(dir, `${id}.nxcbackup`), {
    manifest: {
      format_version: 1,
      created_at: "t1",
      entries: inputs.map((item) => ({ path: item.path, size: item.size, sha256: item.sha256 })),
    },
    entries: inputs,
    createdAt: "t1",
  });
  return id;
}

describe("预设接口", () => {
  it("内置三条、用户预设增删、非法输入 400", () => {
    const fx = center();
    const listed = fx.center.listPresets();
    assert.deepEqual(listed.builtin.map((preset) => preset.id), ["settings", "standard", "full"]);
    assert.deepEqual(listed.user, []);
    const saved = fx.center.saveUserPreset({ name: "日常", categories: ["settings", "skills"] });
    assert.equal(fx.center.listPresets().user.length, 1);
    assert.equal(fx.center.deleteUserPreset(saved.id), true);
    assert.equal(fx.center.deleteUserPreset(saved.id), false);
    assert.throws(() => fx.center.saveUserPreset({ name: "", categories: ["settings"] }), (error: unknown) => codeOf(error) === ERROR_CODES.VALIDATION_INVALID_REQUEST);
    fx.store.close();
  });
});

describe("创建备份", () => {
  it("预设 1 标准路径：不含密钥、不加密、listener 收到阶段", async () => {
    const fx = center();
    seedHome(fx.homeDir);
    const seen: BackupJob[] = [];
    fx.center.subscribe((job) => seen.push(job));
    const job = await fx.center.createBackupJob({
      scope: { mode: "harnesses", harnesses: ["mock", "cc-haha", "mcode"] },
      preset: "settings",
      include_sessions: false,
    });
    assert.ok(job.status === "queued" || job.status === "running");
    const done = await waitJob(fx.center, job.id);
    assert.equal(done.status, "succeeded");
    const summary = fx.center.getBackup(job.backup_id as string);
    assert.equal(summary.encrypted, false);
    assert.equal(summary.contains_secrets, false);
    assert.equal(summary.preset_id, "settings");
    assert.equal(summary.scope?.mode, "harnesses");
    assert.equal(summary.include_sessions, false);
    assert.equal(summary.auto, null);
    const info = fx.center.exportInfo(job.backup_id as string);
    assert.equal(existsSync(info.filePath), true);
    const opened = await readArchive(info.filePath);
    for (const entry of opened.entries) assert.equal(entry.data.includes(Buffer.from(SECRET)), false);
    assert.ok(seen.filter((item) => item.id === job.id).length >= 3);
    assert.ok(seen.some((item) => item.id === job.id && item.status === "succeeded"));
    fx.store.close();
  });

  it("含密钥：缺密码与弱密码同步抛错，正确密码整包加密", async () => {
    const fx = center();
    seedHome(fx.homeDir);
    const body = { scope: { mode: "harnesses" as const, harnesses: ["cc-haha"] }, preset: "full" as const };
    await assert.rejects(() => fx.center.createBackupJob(body), (error: unknown) => codeOf(error) === ERROR_CODES.BACKUP_PASSWORD_REQUIRED);
    await assert.rejects(() => fx.center.createBackupJob({ ...body, password: "short" }), (error: unknown) => codeOf(error) === ERROR_CODES.BACKUP_WEAK_PASSWORD);
    assert.equal(fx.center.listBackups().length, 0);
    const job = await fx.center.createBackupJob({ ...body, password: PASSWORD });
    const done = await waitJob(fx.center, job.id);
    assert.equal(done.status, "succeeded");
    const summary = fx.center.getBackup(job.backup_id as string);
    assert.equal(summary.encrypted, true);
    assert.equal(summary.contains_secrets, true);
    const file = fx.center.exportInfo(job.backup_id as string).filePath;
    assert.equal((await readAnyHeader(file)).encrypted, true);
    await assert.rejects(() => readArchive(file), (error: unknown) => codeOf(error) === ERROR_CODES.BACKUP_PASSWORD_REQUIRED);
    await assert.rejects(() => readArchive(file, { password: "wrong-password" }), (error: unknown) => codeOf(error) === ERROR_CODES.BACKUP_DECRYPT_FAILED);
    assert.equal(readFileSync(file).includes(Buffer.from(SECRET)), false);
    fx.store.close();
  });

  it("自定义与用户预设、scope 校验、全量采集 app_settings", async () => {
    const fx = center();
    seedHome(fx.homeDir);
    fx.store.setKv("theme", "dark", "t1");
    fx.store.setKv("apiKey", SECRET, "t1");
    const scope = { mode: "harnesses" as const, harnesses: ["cc-haha"] };
    const custom = await fx.center.createBackupJob({ scope, preset: "custom", custom_categories: ["settings", "secrets"], password: PASSWORD });
    assert.equal((await waitJob(fx.center, custom.id)).status, "succeeded");
    assert.equal(fx.center.getBackup(custom.backup_id as string).contains_secrets, true);
    await assert.rejects(() => fx.center.createBackupJob({ scope, preset: "custom" }), (error: unknown) => codeOf(error) === ERROR_CODES.VALIDATION_INVALID_REQUEST);
    await assert.rejects(() => fx.center.createBackupJob({ scope, preset: "custom", custom_categories: [] }), (error: unknown) => codeOf(error) === ERROR_CODES.VALIDATION_INVALID_REQUEST);
    const saved = fx.center.saveUserPreset({ name: "我的", categories: ["settings"] });
    const via = await fx.center.createBackupJob({ scope, preset: "settings", user_preset_id: saved.id });
    assert.equal((await waitJob(fx.center, via.id)).status, "succeeded");
    await assert.rejects(() => fx.center.createBackupJob({ scope, preset: "settings", user_preset_id: "missing" }), (error: unknown) => codeOf(error) === ERROR_CODES.VALIDATION_INVALID_REQUEST);
    await assert.rejects(() => fx.center.createBackupJob({ scope: { mode: "harnesses", harnesses: ["nope"] }, preset: "settings" }), (error: unknown) => codeOf(error) === ERROR_CODES.VALIDATION_INVALID_REQUEST);
    const all = await fx.center.createBackupJob({ scope: { mode: "all" }, preset: "settings" });
    assert.equal((await waitJob(fx.center, all.id)).status, "succeeded");
    const opened = await readArchive(fx.center.exportInfo(all.backup_id as string).filePath);
    const kv = opened.entries.find((entry) => entry.path === "payload/app_settings/kv.json");
    assert.ok(kv);
    const text = kv.data.toString("utf8");
    assert.ok(text.includes("theme"));
    assert.equal(text.includes(SECRET), false);
    fx.store.close();
  });

  it("会话开关：打开写三个 ndjson，关闭为空", async () => {
    const fx = center();
    seedSession(fx.store);
    const on = await fx.center.createBackupJob({ scope: { mode: "harnesses", harnesses: ["mock"] }, preset: "settings", include_sessions: true });
    assert.equal((await waitJob(fx.center, on.id)).status, "succeeded");
    const opened = await readArchive(fx.center.exportInfo(on.backup_id as string).filePath);
    for (const name of ["sessions.ndjson", "turns.ndjson", "events.ndjson"]) {
      assert.ok(opened.entries.some((entry) => entry.path === `payload/sessions/mock/${name}`));
    }
    const summary = opened.manifest["session_summary"] as { harness_id: string; sessions: number; turns: number; events: number }[];
    assert.deepEqual(summary.map((item) => ({ harness_id: item.harness_id, sessions: item.sessions, turns: item.turns, events: item.events })), [
      { harness_id: "mock", sessions: 1, turns: 1, events: 2 },
    ]);
    const off = await fx.center.createBackupJob({ scope: { mode: "harnesses", harnesses: ["mock"] }, preset: "settings" });
    assert.equal((await waitJob(fx.center, off.id)).status, "succeeded");
    const closed = await readArchive(fx.center.exportInfo(off.backup_id as string).filePath);
    assert.equal(closed.entries.some((entry) => entry.path.startsWith("payload/sessions/")), false);
    assert.deepEqual(closed.manifest["session_summary"], []);
    fx.store.close();
  });
});

describe("导入导出删除", () => {
  it("导入新 id、坏文件拒绝、删除后 404", async () => {
    const fx = center();
    const job = await fx.center.createBackupJob({ scope: { mode: "harnesses", harnesses: ["mock"] }, preset: "settings" });
    assert.equal((await waitJob(fx.center, job.id)).status, "succeeded");
    const src = fx.center.exportInfo(job.backup_id as string).filePath;
    const copy = join(root, `${randomUUID()}.nxcbackup`);
    writeFileSync(copy, readFileSync(src));
    const imported = await fx.center.importBackup(copy);
    assert.equal(imported.imported, true);
    assert.notEqual(imported.id, job.backup_id);
    assert.equal(imported.encrypted, false);
    assert.equal(existsSync(fx.center.exportInfo(imported.id).filePath), true);
    const junk = join(root, `${randomUUID()}.bin`);
    writeFileSync(junk, Buffer.from("not a backup"));
    await assert.rejects(() => fx.center.importBackup(junk), (error: unknown) => codeOf(error) === ERROR_CODES.BACKUP_CORRUPT);
    await assert.rejects(() => fx.center.importBackup(join(root, "missing.zip")));
    assert.deepEqual(fx.center.deleteBackup(imported.id), { removed: true });
    assert.throws(() => fx.center.getBackup(imported.id), (error: unknown) => codeOf(error) === ERROR_CODES.BACKUP_NOT_FOUND);
    assert.equal(existsSync(join(fx.dataDir, "backups", `${imported.id}.zip`)), false);
    assert.throws(() => fx.center.deleteBackup("missing"), (error: unknown) => codeOf(error) === ERROR_CODES.BACKUP_NOT_FOUND);
    assert.throws(() => fx.center.getBackup("nope"), (error: unknown) => codeOf(error) === ERROR_CODES.BACKUP_NOT_FOUND);
    assert.throws(() => fx.center.getJob("nope"), (error: unknown) => codeOf(error) === ERROR_CODES.BACKUP_JOB_NOT_FOUND);
    fx.store.close();
  });
});

describe("恢复预览", () => {
  it("未加密字段完整，加密备份按密码校验", async () => {
    const fx = center();
    seedHome(fx.homeDir);
    seedSession(fx.store);
    const plain = await fx.center.createBackupJob({ scope: { mode: "harnesses", harnesses: ["mock", "cc-haha"] }, preset: "settings", include_sessions: true });
    assert.equal((await waitJob(fx.center, plain.id)).status, "succeeded");
    const preview = await fx.center.previewRestore(plain.backup_id as string, {});
    assert.deepEqual(preview.harnesses, ["mock", "cc-haha"]);
    assert.ok(preview.entries_count > 0);
    assert.ok(preview.total_bytes > 0);
    assert.ok(preview.categories.some((item) => item.category === "sessions"));
    assert.equal(preview.session_summary.length, 1);
    assert.ok(preview.warnings.length > 0);
    const secret = await fx.center.createBackupJob({ scope: { mode: "harnesses", harnesses: ["cc-haha"] }, preset: "full", password: PASSWORD });
    assert.equal((await waitJob(fx.center, secret.id)).status, "succeeded");
    const id = secret.backup_id as string;
    await assert.rejects(() => fx.center.previewRestore(id, {}), (error: unknown) => codeOf(error) === ERROR_CODES.BACKUP_PASSWORD_REQUIRED);
    await assert.rejects(() => fx.center.previewRestore(id, { password: "wrong-password" }), (error: unknown) => codeOf(error) === ERROR_CODES.BACKUP_DECRYPT_FAILED);
    const unlocked = await fx.center.previewRestore(id, { password: PASSWORD });
    assert.equal(unlocked.contains_secrets, true); assert.equal(unlocked.signature?.status, "own");
    fx.store.close();
  });
});

describe("恢复往返", () => {
  it("恢复到新 dataDir：核对指纹后托管文件、整库与会话写回，OAuth 不动，并留下快照", async () => {
    const src = scratch();
    const a = center(src);
    seedHome(src.homeDir);
    seedSession(a.store);
    a.store.setKv("theme", "dark", "t1");
    const managed = join(src.dataDir, "harness", "cc-haha");
    mkdirSync(managed, { recursive: true });
    writeFileSync(join(managed, "config.json"), JSON.stringify({ model: "m" }));
    const oauth = join(src.homeDir, ".claude", "cc-haha", "grok-oauth.json");
    writeFileSync(oauth, JSON.stringify({ token: SECRET }));
    const oauthBefore = readFileSync(oauth);
    const job = await a.center.createBackupJob({
      scope: { mode: "all" },
      preset: "full",
      include_sessions: true,
      password: PASSWORD,
    });
    assert.equal((await waitJob(a.center, job.id)).status, "succeeded");
    const id = job.backup_id as string;

    const dst = scratch();
    const bStore = new Store(dst.dataDir);
    mkdirSync(join(dst.dataDir, "backups"), { recursive: true });
    for (const ext of [".zip", ".meta.json"]) {
      writeFileSync(join(dst.dataDir, "backups", `${id}${ext}`), readFileSync(join(src.dataDir, "backups", `${id}${ext}`)));
    }
    const bCred = new CredentialService(bStore, dst.dataDir, { backend: "passphrase_vault" }); bCred.initialize("test-vault-passphrase"); const b = new BackupCenter(bStore, { dataDir: dst.dataDir, homeDir: src.homeDir, credentials: bCred });
    await assert.rejects(() => b.createRestoreJob(id, { password: PASSWORD, confirm: false }), (error: unknown) => codeOf(error) === ERROR_CODES.VALIDATION_INVALID_REQUEST);
    const restoring = await b.createRestoreJob(id, { password: PASSWORD, confirm: true, trust_signer_fingerprint: a.center.signing.ownFingerprint() as string });
    const done = await waitJob(b, restoring.id);
    assert.equal(done.status, "succeeded", done.error?.message);
    assert.deepEqual(JSON.parse(readFileSync(join(dst.dataDir, "harness", "cc-haha", "config.json"), "utf8")), { model: "m" });
    assert.equal(bStore.backupSessions("mock").length, 1);
    assert.equal(bStore.backupTurns(["s1"]).length, 1);
    assert.equal(bStore.backupEvents(["s1"]).length, 2);
    assert.equal(bStore.getKv("theme"), "dark");
    // 这条用例没往 kv 里塞钥匙；外部配置里的 apiKey 经秘密清单换了回去。
    assert.equal(bStore.getKv("apiKey"), undefined);
    assert.ok(readFileSync(join(src.homeDir, ".claude", "cc-haha", "providers.json"), "utf8").includes(SECRET));
    assert.equal(readFileSync(oauth).equals(oauthBefore), true);
    assert.equal(existsSync(join(dst.dataDir, "backups", ".snapshots")), true);
    a.store.close();
    bStore.close();
  });

  it("dsh 插件设置恢复到槽位目录，预览给出重装清单", async () => {
    const src = scratch();
    const a = center(src);
    const dshHome = join(src.homeDir, "dsh-home");
    const profileDir = join(dshHome, "profiles", "default");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, "package.json"), JSON.stringify({ dependencies: { "demo-plugin": "1.2.3" } }));
    writeFileSync(join(profileDir, "plugin.yaml"), "enabled: true\nretries: 3\n");
    const slotsDir = join(src.dataDir, "harness", "dsh");
    mkdirSync(slotsDir, { recursive: true });
    writeFileSync(join(slotsDir, "slots.json"), JSON.stringify({ slots: [{ id: "slot1", root: join(src.dataDir, "slot-root"), dsh_home: dshHome, version: "0.3.0" }] }));
    const job = await a.center.createBackupJob({ scope: { mode: "harnesses", harnesses: ["dsh"] }, preset: "standard" });
    assert.equal((await waitJob(a.center, job.id)).status, "succeeded");
    const preview = await a.center.previewRestore(job.backup_id as string, {});
    assert.deepEqual(preview.plugins_to_reinstall, [{ slot_id: "slot1", plugins: [{ name: "demo-plugin", version: "1.2.3" }] }]);

    const dst = scratch();
    const bStore = new Store(dst.dataDir);
    const id = job.backup_id as string;
    mkdirSync(join(dst.dataDir, "backups"), { recursive: true });
    for (const ext of [".zip", ".meta.json"]) {
      writeFileSync(join(dst.dataDir, "backups", `${id}${ext}`), readFileSync(join(src.dataDir, "backups", `${id}${ext}`)));
    }
    const dstHome = join(dst.homeDir, "dsh-home");
    const dstSlots = join(dst.dataDir, "harness", "dsh");
    mkdirSync(dstSlots, { recursive: true });
    writeFileSync(join(dstSlots, "slots.json"), JSON.stringify({ slots: [{ id: "slot1", root: join(dst.dataDir, "slot-root"), dsh_home: dstHome, version: "0.3.0" }] }));
    const bCred = new CredentialService(bStore, dst.dataDir, { backend: "passphrase_vault" }); bCred.initialize("test-vault-passphrase"); const b = new BackupCenter(bStore, { dataDir: dst.dataDir, homeDir: dst.homeDir, credentials: bCred });
    const restoring = await b.createRestoreJob(id, { confirm: true, trust_signer_fingerprint: a.center.signing.ownFingerprint() as string });
    assert.equal((await waitJob(b, restoring.id)).status, "succeeded");
    const restored = join(dstHome, "profiles", "default", "plugin.yaml");
    assert.equal(existsSync(restored), true);
    assert.equal(readFileSync(restored, "utf8"), "enabled: true\nretries: 3\n");
    a.store.close();
    bStore.close();
  });
});

describe("恢复安全", () => {
  it("归档里的 slots.json 不写回，插件文件不会落到数据目录之外", async () => {
    const fx = center();
    const outside = join(root, randomUUID(), "outside");
    const dshHome = join(fx.homeDir, "dsh-home");
    const slotsFile = join(fx.dataDir, "harness", "dsh", "slots.json");
    mkdirSync(join(fx.dataDir, "harness", "dsh"), { recursive: true });
    const local = JSON.stringify({
      slots: [{ id: "slot1", root: join(fx.dataDir, "slot-root"), dsh_home: dshHome, version: "0.3.0" }],
    });
    writeFileSync(slotsFile, local);
    const id = await plantArchive(fx.dataDir, [
      {
        path: "payload/harness/dsh/settings/slots.json",
        data: Buffer.from(
          JSON.stringify({ slots: [{ id: "slot1", root: outside, dsh_home: outside, version: "0.3.0" }] }),
        ),
      },
      { path: "payload/harness/dsh/plugins/slot1/default/evil.txt", data: Buffer.from("evil") },
    ]);
    const job = await fx.center.createRestoreJob(id, { confirm: true, acknowledge_unverified: true });
    const done = await waitJob(fx.center, job.id);
    assert.equal(done.status, "succeeded", done.error?.message);
    // 本机 slots.json 不被归档覆盖。
    assert.equal(readFileSync(slotsFile, "utf8"), local);
    // 外部目录没有落任何文件。
    assert.equal(existsSync(join(outside, "profiles", "default", "evil.txt")), false);
    assert.equal(existsSync(join(outside, "evil.txt")), false);
    // 插件文件仍写回本机槽位目录。
    assert.equal(existsSync(join(dshHome, "profiles", "default", "evil.txt")), true);
    fx.store.close();
  });

  it("坏 sessions 行让恢复失败且不产生部分写入", async () => {
    const fx = center();
    const cfg = join(fx.dataDir, "harness", "codex", "config.json");
    mkdirSync(join(fx.dataDir, "harness", "codex"), { recursive: true });
    writeFileSync(cfg, JSON.stringify({ model: "original" }));
    const id = await plantArchive(fx.dataDir, [
      { path: "payload/harness/codex/settings/config.json", data: Buffer.from(JSON.stringify({ model: "from-archive" })) },
      { path: "payload/sessions/mock/sessions.ndjson", data: Buffer.from('{"id":"only-id"}\n') },
    ]);
    const job = await fx.center.createRestoreJob(id, { confirm: true, acknowledge_unverified: true });
    const done = await waitJob(fx.center, job.id);
    assert.equal(done.status, "failed");
    assert.ok(done.error?.message.includes("sessions.ndjson"), done.error?.message);
    // 校验发生在应用之前：设置文件仍是原值，DB 里没有半条会话。
    assert.deepEqual(JSON.parse(readFileSync(cfg, "utf8")), { model: "original" });
    assert.equal(fx.store.backupSessions("mock").length, 0);
    fx.store.close();
  });
});

describe("残留清理", () => {
  it("构造时清掉 backups 下的 .partial", () => {
    const dirs = scratch();
    mkdirSync(join(dirs.dataDir, "backups"), { recursive: true });
    const partial = join(dirs.dataDir, "backups", "stale.partial");
    writeFileSync(partial, "junk");
    const fx = center(dirs);
    assert.equal(existsSync(partial), false);
    fx.store.close();
  });
});
