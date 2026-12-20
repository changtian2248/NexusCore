import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { BackupJob, BackupSummary, RestorePreview, UserBackupPreset } from "@nexuscore/contracts";
import { ERROR_CODES } from "@nexuscore/contracts";
import { WebSocket } from "ws";
import { createApp, type AppHandle } from "../src/app.js";
import type { BackupDeps } from "../src/backup/service.js";

const TOKEN = "test-token";
const FAKE_SECRET = "sk-test-fake-000000";
const PASSWORD = "correct-horse-1";
const roots: string[] = [];

after(() => {
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 个别临时目录仍被占用时不让清理拖垮整组。
    }
  }
});

interface Booted extends AppHandle {
  base: string;
  dir: string;
  home: string;
}

/** 真实 HTTP + 临时 dataDir + 临时 homeDir；绝不读用户真实 home。 */
async function bootBackup(overrides: Partial<BackupDeps> = {}): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-backup-api-"));
  roots.push(dir);
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN, NEXUSCORE_CREDENTIAL_BACKEND: "passphrase_vault" },
    undefined,
    { backup: { homeDir: home, ...overrides } },
  );
  app.credentials.initialize("test-vault-passphrase");
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return { ...app, base: `http://127.0.0.1:${address.port}`, dir, home };
}

async function api(
  app: Booted,
  method: string,
  path: string,
  options: { body?: unknown; token?: string | null } = {},
): Promise<{ status: number; json: unknown }> {
  const headers: Record<string, string> = {};
  if (options.token !== null) headers["authorization"] = `Bearer ${options.token ?? TOKEN}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const response = await fetch(`${app.base}${path}`, init);
  return { status: response.status, json: (await response.json()) as unknown };
}

function codeOf(json: unknown): string {
  return (json as { error: { code: string } }).error.code;
}

function seedHome(home: string): void {
  const cc = join(home, ".claude", "cc-haha");
  mkdirSync(cc, { recursive: true });
  writeFileSync(join(cc, "providers.json"), JSON.stringify({ name: "p", apiKey: FAKE_SECRET }));
  const minimax = join(home, ".minimax");
  mkdirSync(minimax, { recursive: true });
  writeFileSync(join(minimax, "config.yaml"), `model: x\napiKey: ${FAKE_SECRET}\n`);
}

function seedManaged(dir: string): void {
  const managed = join(dir, "harness", "cc-haha");
  mkdirSync(managed, { recursive: true });
  writeFileSync(join(managed, "config.json"), JSON.stringify({ model: "m" }));
}

async function waitJob(app: Booted, id: string, timeoutMs = 5000): Promise<BackupJob> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { json } = await api(app, "GET", `/api/v1/backup/jobs/${id}`);
    const job = (json as { job: BackupJob }).job;
    if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") return job;
    if (Date.now() >= deadline) return job;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function createBackup(
  app: Booted,
  body: unknown,
): Promise<{ status: number; json: unknown; job: BackupJob }> {
  const created = await api(app, "POST", "/api/v1/backups", { body });
  const job = (created.json as { job?: BackupJob }).job;
  assert.ok(job, `创建备份没有返回任务: ${JSON.stringify(created.json)}`);
  return { status: created.status, json: created.json, job };
}

async function backupAndWait(app: Booted, body: unknown): Promise<BackupJob> {
  const created = await createBackup(app, body);
  assert.equal(created.status, 202);
  const done = await waitJob(app, created.job.id);
  assert.equal(done.status, "succeeded", done.error?.message ?? "");
  return done;
}

describe("备份中心 HTTP", () => {
  it("不带 token 返回 401", async () => {
    const app = await bootBackup();
    const { status, json } = await api(app, "GET", "/api/v1/backups", { token: null });
    assert.equal(status, 401);
    assert.equal(codeOf(json), ERROR_CODES.AUTH_UNAUTHORIZED);
    await app.close();
  });

  it("预设：内置三条、用户预设增删、非法输入 400", async () => {
    const app = await bootBackup();
    const listed = await api(app, "GET", "/api/v1/backup/presets");
    assert.equal(listed.status, 200);
    const presets = listed.json as {
      builtin: { id: string; label: string; categories: string[] }[];
      user: UserBackupPreset[];
    };
    assert.deepEqual(presets.builtin.map((item) => item.id), ["settings", "standard", "full"]);
    for (const item of presets.builtin) {
      assert.ok(item.label);
      assert.ok(item.categories.length > 0);
    }
    assert.deepEqual(presets.user, []);

    const saved = await api(app, "POST", "/api/v1/backup/presets", {
      body: { name: "我的常用", categories: ["settings", "skills"] },
    });
    assert.equal(saved.status, 201);
    const preset = (saved.json as { preset: UserBackupPreset }).preset;
    assert.ok(preset.id);
    assert.equal(preset.name, "我的常用");
    assert.deepEqual(preset.categories, ["settings", "skills"]);
    assert.ok(preset.created_at);

    const again = await api(app, "GET", "/api/v1/backup/presets");
    assert.ok((again.json as { user: UserBackupPreset[] }).user.some((item) => item.id === preset.id));

    const removed = await api(app, "DELETE", `/api/v1/backup/presets/${preset.id}`);
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.json, { removed: true });

    const missing = await api(app, "DELETE", `/api/v1/backup/presets/${preset.id}`);
    assert.equal(missing.status, 404);
    assert.equal(codeOf(missing.json), ERROR_CODES.BACKUP_NOT_FOUND);

    const builtin = await api(app, "DELETE", "/api/v1/backup/presets/settings");
    assert.equal(builtin.status, 404);
    assert.equal(codeOf(builtin.json), ERROR_CODES.BACKUP_NOT_FOUND);

    const invalid = await api(app, "POST", "/api/v1/backup/presets", { body: { name: "", categories: [] } });
    assert.equal(invalid.status, 400);
    assert.equal(codeOf(invalid.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
    await app.close();
  });

  it("备份成功端到端：202 → 轮询 succeeded → 列表与详情一致 → 归档落盘", async () => {
    const app = await bootBackup();
    seedHome(app.home);
    seedManaged(app.dir);

    const created = await createBackup(app, { scope: { mode: "all" }, preset: "settings" });
    assert.equal(created.status, 202);
    assert.equal(created.job.kind, "backup");
    assert.ok(created.job.backup_id);

    const done = await waitJob(app, created.job.id);
    assert.equal(done.status, "succeeded", done.error?.message ?? "");
    assert.ok(done.ended_at);

    const id = created.job.backup_id as string;
    const listed = await api(app, "GET", "/api/v1/backups");
    const backups = (listed.json as { backups: BackupSummary[] }).backups;
    const found = backups.find((item) => item.id === id);
    assert.ok(found, "列表里没有这条备份");
    assert.equal(found.encrypted, false);
    assert.equal(found.include_sessions, false);

    const detail = await api(app, "GET", `/api/v1/backups/${id}`);
    assert.equal(detail.status, 200);
    assert.deepEqual((detail.json as { backup: BackupSummary }).backup, found);

    assert.equal(existsSync(join(app.dir, "backups", `${id}.zip`)), true);
    await app.close();
  });

  it("加密备份与口令：缺密码、弱密码、错密码都被拒，正确密码可预览", async () => {
    const app = await bootBackup();
    seedHome(app.home);
    seedManaged(app.dir);

    const noPassword = await api(app, "POST", "/api/v1/backups", {
      body: { scope: { mode: "all" }, preset: "full" },
    });
    assert.equal(noPassword.status, 400);
    assert.equal(codeOf(noPassword.json), ERROR_CODES.BACKUP_PASSWORD_REQUIRED);

    const weak = await api(app, "POST", "/api/v1/backups", {
      body: { scope: { mode: "all" }, preset: "full", password: "123" },
    });
    assert.equal(weak.status, 400);
    assert.equal(codeOf(weak.json), ERROR_CODES.BACKUP_WEAK_PASSWORD);

    const done = await backupAndWait(app, {
      scope: { mode: "all" },
      preset: "full",
      password: PASSWORD,
    });
    const id = done.backup_id as string;
    const detail = await api(app, "GET", `/api/v1/backups/${id}`);
    assert.equal((detail.json as { backup: BackupSummary }).backup.encrypted, true);

    const wrong = await api(app, "POST", `/api/v1/backups/${id}/restore/preview`, {
      body: { password: "wrong-horse-9" },
    });
    assert.equal(wrong.status, 400);
    assert.equal(codeOf(wrong.json), ERROR_CODES.BACKUP_DECRYPT_FAILED);

    const right = await api(app, "POST", `/api/v1/backups/${id}/restore/preview`, {
      body: { password: PASSWORD },
    });
    assert.equal(right.status, 200);
    const preview = right.json as RestorePreview;
    assert.equal(preview.requires_password, true);
    assert.ok(preview.entries_count > 0);
    await app.close();
  });

  it("恢复预览与恢复：缺 confirm 400、确认后 202、留下恢复前快照", async () => {
    const app = await bootBackup();
    seedHome(app.home);
    seedManaged(app.dir);
    const done = await backupAndWait(app, { scope: { mode: "all" }, preset: "settings" });
    const id = done.backup_id as string;

    const preview = await api(app, "POST", `/api/v1/backups/${id}/restore/preview`, { body: {} });
    assert.equal(preview.status, 200);
    const body = preview.json as RestorePreview;
    assert.equal(body.backup_id, id);
    assert.equal(typeof body.encrypted, "boolean");
    assert.equal(typeof body.requires_password, "boolean");
    assert.ok(body.entries_count > 0);
    assert.ok(Array.isArray(body.categories));
    assert.ok(Array.isArray(body.warnings));

    const unconfirmed = await api(app, "POST", `/api/v1/backups/${id}/restore`, { body: {} });
    assert.equal(unconfirmed.status, 400);
    assert.equal(codeOf(unconfirmed.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);

    const created = await api(app, "POST", `/api/v1/backups/${id}/restore`, { body: { confirm: true } });
    assert.equal(created.status, 202);
    const restoreJob = (created.json as { job: BackupJob }).job;
    assert.equal(restoreJob.kind, "restore");
    const restored = await waitJob(app, restoreJob.id);
    assert.equal(restored.status, "succeeded", restored.error?.message ?? "");

    const backups = (await api(app, "GET", "/api/v1/backups")).json as { backups: BackupSummary[] };
    assert.equal(existsSync(join(app.dir, "backups", ".snapshots")), true); void backups;

    const jobs = (await api(app, "GET", "/api/v1/backup/jobs")).json as { jobs: BackupJob[] };
    assert.ok(jobs.jobs.some((job) => job.kind === "backup"));
    assert.ok(jobs.jobs.some((job) => job.kind === "restore"));
    await app.close();
  });

  it("负向与 404：幽灵 id、任务不存在、删除后文件消失、非法请求体", async () => {
    const app = await bootBackup();
    seedHome(app.home);
    seedManaged(app.dir);

    const ghost = await api(app, "GET", "/api/v1/backups/ghost");
    assert.equal(ghost.status, 404);
    assert.equal(codeOf(ghost.json), ERROR_CODES.BACKUP_NOT_FOUND);

    const ghostDelete = await api(app, "DELETE", "/api/v1/backups/ghost");
    assert.equal(ghostDelete.status, 404);
    assert.equal(codeOf(ghostDelete.json), ERROR_CODES.BACKUP_NOT_FOUND);

    const ghostPreview = await api(app, "POST", "/api/v1/backups/ghost/restore/preview", { body: {} });
    assert.equal(ghostPreview.status, 404);
    assert.equal(codeOf(ghostPreview.json), ERROR_CODES.BACKUP_NOT_FOUND);

    const ghostJob = await api(app, "GET", "/api/v1/backup/jobs/ghost");
    assert.equal(ghostJob.status, 404);
    assert.equal(codeOf(ghostJob.json), ERROR_CODES.BACKUP_JOB_NOT_FOUND);

    const done = await backupAndWait(app, { scope: { mode: "all" }, preset: "settings" });
    const id = done.backup_id as string;
    const file = join(app.dir, "backups", `${id}.zip`);
    assert.equal(existsSync(file), true);
    const removed = await api(app, "DELETE", `/api/v1/backups/${id}`);
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.json, { removed: true });
    assert.equal(existsSync(file), false);
    const after = await api(app, "GET", `/api/v1/backups/${id}`);
    assert.equal(after.status, 404);
    assert.equal(codeOf(after.json), ERROR_CODES.BACKUP_NOT_FOUND);

    const emptyScope = await api(app, "POST", "/api/v1/backups", {
      body: { scope: { mode: "harnesses", harnesses: [] }, preset: "settings" },
    });
    assert.equal(emptyScope.status, 400);
    assert.equal(codeOf(emptyScope.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);

    const unknownPreset = await api(app, "POST", "/api/v1/backups", {
      body: { scope: { mode: "all" }, preset: "nope" },
    });
    assert.equal(unknownPreset.status, 400);
    assert.equal(codeOf(unknownPreset.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
    await app.close();
  });

  it("导出：octet-stream + attachment + ZIP 魔数 + 长度等于文件大小", async () => {
    const app = await bootBackup();
    seedHome(app.home);
    seedManaged(app.dir);
    const done = await backupAndWait(app, { scope: { mode: "all" }, preset: "settings" });
    const id = done.backup_id as string;

    const response = await fetch(`${app.base}/api/v1/backups/${id}/export`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(response.status, 200);
    assert.ok(response.headers.get("content-type")?.includes("application/octet-stream"));
    const disposition = response.headers.get("content-disposition") ?? "";
    assert.ok(disposition.includes("attachment"));
    assert.ok(disposition.includes(`${id}.zip`));
    const buf = Buffer.from(await response.arrayBuffer());
    assert.equal(buf.subarray(0, 2).toString("ascii"), "PK");
    assert.equal(buf.length, statSync(join(app.dir, "backups", `${id}.zip`)).size);
    assert.equal(buf.equals(readFileSync(join(app.dir, "backups", `${id}.zip`))), true);
    await app.close();
  });

  it("导入：新 id、字节一致、坏文件与缺 path 被拒", async () => {
    const app = await bootBackup();
    seedHome(app.home);
    seedManaged(app.dir);
    const done = await backupAndWait(app, { scope: { mode: "all" }, preset: "settings" });
    const id = done.backup_id as string;

    const external = join(app.dir, "external");
    mkdirSync(external, { recursive: true });
    const copy = join(external, "copy.zip");
    copyFileSync(join(app.dir, "backups", `${id}.zip`), copy);

    const imported = await api(app, "POST", "/api/v1/backups/import", { body: { path: copy } });
    assert.equal(imported.status, 201);
    const summary = (imported.json as { backup: BackupSummary }).backup;
    assert.equal(summary.imported, true);
    assert.notEqual(summary.id, id);

    const listed = (await api(app, "GET", "/api/v1/backups")).json as { backups: BackupSummary[] };
    assert.ok(listed.backups.some((item) => item.id === summary.id));

    const exported = await fetch(`${app.base}/api/v1/backups/${summary.id}/export`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const buf = Buffer.from(await exported.arrayBuffer());
    assert.equal(buf.equals(readFileSync(copy)), true);

    const junk = join(external, "junk.bin");
    writeFileSync(junk, "not a backup");
    const corrupt = await api(app, "POST", "/api/v1/backups/import", { body: { path: junk } });
    assert.equal(corrupt.status, 400);
    assert.equal(codeOf(corrupt.json), ERROR_CODES.BACKUP_CORRUPT);

    const missingFile = await api(app, "POST", "/api/v1/backups/import", {
      body: { path: join(external, "missing.zip") },
    });
    assert.equal(missingFile.status, 400);
    assert.equal(codeOf(missingFile.json), ERROR_CODES.BACKUP_CORRUPT);

    const noPath = await api(app, "POST", "/api/v1/backups/import", { body: {} });
    assert.equal(noPath.status, 400);
    assert.equal(codeOf(noPath.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
    await app.close();
  });

  it("WS 广播备份任务，events 的 head_seq 不动", async () => {
    const app = await bootBackup();
    seedHome(app.home);
    seedManaged(app.dir);

    const ws = new WebSocket(`${app.base.replace("http", "ws")}/ws?token=${TOKEN}&after_seq=0`);
    const jobs: BackupJob[] = [];
    const ready = new Promise<void>((resolve, reject) => {
      ws.on("message", (data) => {
        const parsed = JSON.parse(String(data)) as { type: string; job?: BackupJob };
        if (parsed.type === "ready") resolve();
        if (parsed.type === "backup.job" && parsed.job) jobs.push(parsed.job);
      });
      ws.on("error", reject);
    });
    await ready;

    const created = await createBackup(app, { scope: { mode: "all" }, preset: "settings" });
    const id = created.job.id;
    const deadline = Date.now() + 5000;
    while (!jobs.some((job) => job.id === id && job.status === "succeeded")) {
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.ok(jobs.length >= 1);
    assert.equal(jobs.at(-1)?.status, "succeeded");

    const events = await api(app, "GET", "/api/v1/events");
    assert.equal((events.json as { head_seq: number }).head_seq, 0);

    await waitJob(app, id);
    ws.close();
    await app.close();
  });
});
