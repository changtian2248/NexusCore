import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { Readable } from "node:stream";
import { after, describe, it } from "node:test";
import type { InstallJob, InstallOverview, SlotInfo } from "@nexuscore/contracts";
import { ERROR_CODES } from "@nexuscore/contracts";
import { WebSocket } from "ws";
import { createApp, type AppHandle } from "../src/app.js";
import type { InstallJobRow } from "../src/db.js";
import type { InstallDeps, SpawnedProcess } from "../src/install/engine.js";
import { dshSlotRoot } from "../src/install/slots.js";

const TOKEN = "test-token";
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
}

async function bootInstall(overrides: Partial<InstallDeps> = {}): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-install-api-"));
  roots.push(dir);
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      install: {
        fetchImpl: fakeFetch(["1.0.0", "1.2.0", "1.10.0"]) as unknown as typeof fetch,
        spawnImpl: fakeSpawn("ok", "1.2.0"),
        statfsImpl: () => ({ bavail: 10_000, bsize: 4096 }),
        killTreeImpl: () => {},
        npmCliPath: join(dir, "fake-npm-cli.js"),
        minFreeBytes: 1,
        ...overrides,
      },
    },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return { ...app, base: `http://127.0.0.1:${address.port}`, dir };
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

function registryBody(versions: string[]): unknown {
  return {
    "dist-tags": { latest: "1.2.0" },
    versions: Object.fromEntries(versions.map((version) => [version, {}])),
  };
}

function fakeFetch(versions: string[], fail = false): (url: string, init?: { signal?: AbortSignal }) => Promise<unknown> {
  return async () => {
    if (fail) throw new Error("network down");
    return { ok: true, status: 200, json: async () => registryBody(versions) };
  };
}

class FakeChild extends EventEmitter implements SpawnedProcess {
  stdout: Readable;
  stderr: Readable;
  pid?: number;
  constructor(pid?: number) {
    super();
    this.stdout = new Readable({ read() {} });
    this.stderr = new Readable({ read() {} });
    if (pid !== undefined) this.pid = pid;
  }
  kill(): boolean {
    this.emit("exit", null);
    return true;
  }
}

type SpawnMode = "ok" | "hang";

function fakeSpawn(mode: SpawnMode, version: string, pid?: number) {
  const children: FakeChild[] = [];
  const impl = (
    _command: string,
    args: string[],
    _options: { cwd: string; env: NodeJS.ProcessEnv; stdio: ["ignore", "pipe", "pipe"]; windowsHide: boolean },
  ): SpawnedProcess => {
    const child = new FakeChild(pid);
    children.push(child);
    const prefix = args[args.indexOf("--prefix") + 1] ?? "";
    const spec = args[args.length - 1] ?? "";
    const cut = spec.lastIndexOf("@");
    const pkgName = cut > 0 ? spec.slice(0, cut) : spec;
    const shortName = pkgName.split("/").pop() ?? pkgName;
    const entryRel = shortName === "dsh" ? join("lib", "bin.js") : shortName === "codex" ? join("bin", "codex.js") : "cli.js";
    setImmediate(() => {
      if (mode === "hang") return;
      const dir = join(prefix, "node_modules", ...pkgName.split("/"));
      mkdirSync(join(dir, dirname(entryRel)), { recursive: true });
      writeFileSync(join(dir, entryRel), "");
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: pkgName, version, bin: { [shortName]: `./${entryRel.replaceAll("\\", "/")}` } }),
      );
      child.emit("exit", 0);
    });
    return child;
  };
  return Object.assign(impl, { children });
}

async function waitJob(app: Booted, id: string, timeoutMs = 3000): Promise<InstallJob> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { json } = await api(app, "GET", `/api/v1/install/jobs/${id}`);
    const job = (json as { job: InstallJob }).job;
    if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") return job;
    if (Date.now() >= deadline) return job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("安装中心 HTTP", () => {
  it("不带 token 返回 401", async () => {
    const app = await bootInstall();
    const { status, json } = await api(app, "GET", "/api/v1/install/overview", { token: null });
    assert.equal(status, 401);
    assert.equal(codeOf(json), ERROR_CODES.AUTH_UNAUTHORIZED);
    await app.close();
  });

  it("overview 返回 8 条且字段齐全", async () => {
    const app = await bootInstall();
    const { status, json } = await api(app, "GET", "/api/v1/install/overview");
    assert.equal(status, 200);
    const overview = json as InstallOverview;
    assert.equal(overview.harnesses.length, 8);
    const byId = new Map(overview.harnesses.map((item) => [item.harness_id, item]));
    for (const item of overview.harnesses) {
      assert.ok(item.name);
      assert.equal(typeof item.installed, "boolean");
      assert.ok(item.availability);
      assert.ok(item.detected_via);
    }
    assert.equal(byId.get("mock")!.installable, "builtin");
    assert.equal(byId.get("dsh")!.installable, "one_click");
    assert.deepEqual(byId.get("dsh")!.slots, []);
    for (const id of ["mcode", "claude-code", "codex"]) {
      assert.equal(byId.get(id)!.installable, "one_click");
      assert.equal(byId.get(id)!.manual_hint, null);
    }
    for (const id of ["cc-haha", "antigravity", "hermes"]) {
      assert.equal(byId.get(id)!.installable, "manual");
      assert.ok(byId.get(id)!.manual_hint);
    }
    assert.deepEqual(overview.onboarding, { first_run: true, dismissed: false });
    await app.close();
  });

  it("onboarding 关闭后重启仍保持", async () => {
    const app = await bootInstall();
    const dismissed = await api(app, "POST", "/api/v1/onboarding/dismiss");
    assert.deepEqual(dismissed.json, { first_run: false, dismissed: true });
    const again = await api(app, "GET", "/api/v1/onboarding");
    assert.deepEqual(again.json, { first_run: false, dismissed: true });
    const { dir } = app;
    await app.close();

    const restarted = await createApp(
      { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
      undefined,
      { install: { minFreeBytes: 1, npmCliPath: join(dir, "fake-npm-cli.js") } },
    );
    const address = restarted.server.app.server.address();
    if (address === null || typeof address === "string") throw new Error("没绑上端口");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/onboarding`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.deepEqual(await response.json(), { first_run: false, dismissed: true });
    await restarted.close();
  });

  it("versions：排序、不允许、未知 harness、网络失败", async () => {
    const app = await bootInstall();
    const ok = await api(app, "GET", "/api/v1/install/catalog/dsh/versions");
    assert.equal(ok.status, 200);
    const body = ok.json as { dist_tags: Record<string, string>; versions: string[] };
    assert.equal(body.dist_tags["latest"], "1.2.0");
    assert.deepEqual(body.versions, ["1.10.0", "1.2.0", "1.0.0"]);

    const denied = await api(app, "GET", "/api/v1/install/catalog/cc-haha/versions");
    assert.equal(denied.status, 400);
    assert.equal(codeOf(denied.json), ERROR_CODES.INSTALL_NOT_ALLOWED);

    const missing = await api(app, "GET", "/api/v1/install/catalog/ghost/versions");
    assert.equal(missing.status, 404);
    assert.equal(codeOf(missing.json), ERROR_CODES.HARNESS_NOT_FOUND);

    const mcode = await api(app, "GET", "/api/v1/install/catalog/mcode/versions");
    assert.equal(mcode.status, 200);
    await app.close();

    const broken = await bootInstall({ fetchImpl: fakeFetch([], true) as unknown as typeof fetch });
    const network = await api(broken, "GET", "/api/v1/install/catalog/dsh/versions");
    assert.equal(network.status, 502);
    assert.equal(codeOf(network.json), ERROR_CODES.INSTALL_NETWORK);
    await broken.close();
  });

  it("安装成功后槽位 ready，overview 反映出来", async () => {
    const app = await bootInstall();
    const created = await api(app, "POST", "/api/v1/install/jobs", {
      body: { harness: "dsh", version: "1.2.0" },
    });
    assert.equal(created.status, 202);
    const createdJob = (created.json as { job: InstallJob }).job;
    assert.ok(createdJob.status === "queued" || createdJob.status === "running");

    const done = await waitJob(app, createdJob.id);
    assert.equal(done.status, "succeeded");

    const listed = await api(app, "GET", "/api/v1/install/jobs");
    assert.ok((listed.json as { jobs: InstallJob[] }).jobs.some((job) => job.id === createdJob.id));

    const slots = await api(app, "GET", "/api/v1/slots?harness=dsh");
    const slotList = (slots.json as { slots: SlotInfo[] }).slots;
    assert.equal(slotList.length, 1);
    assert.equal(slotList[0]!.status, "ready");

    const overview = await api(app, "GET", "/api/v1/install/overview");
    const dsh = (overview.json as InstallOverview).harnesses.find((item) => item.harness_id === "dsh")!;
    assert.equal(dsh.availability, "not_configured"); // A1：槽位在，凭据未知
    assert.equal(dsh.slots.length, 1);
    assert.equal(dsh.detected_via, "slot");
    await app.close();
  });

  it("mcode 安装成功后槽位 ready，overview 反映出来", async () => {
    const app = await bootInstall();
    const created = await api(app, "POST", "/api/v1/install/jobs", {
      body: { harness: "mcode", version: "1.2.0" },
    });
    assert.equal(created.status, 202);
    const createdJob = (created.json as { job: InstallJob }).job;
    const done = await waitJob(app, createdJob.id);
    assert.equal(done.status, "succeeded");

    const slots = await api(app, "GET", "/api/v1/slots?harness=mcode");
    const slotList = (slots.json as { slots: SlotInfo[] }).slots;
    assert.equal(slotList.length, 1);
    assert.equal(slotList[0]!.status, "ready");

    const overview = await api(app, "GET", "/api/v1/install/overview");
    const mcode = (overview.json as InstallOverview).harnesses.find((item) => item.harness_id === "mcode")!;
    assert.equal(mcode.slots.length, 1);
    await app.close();
  });

  it("安装负向：版本不存在、不允许、非法槽位、磁盘不足、并发冲突", async () => {
    const app = await bootInstall();
    const unknown = await api(app, "POST", "/api/v1/install/jobs", {
      body: { harness: "dsh", version: "9.9.9" },
    });
    assert.equal(unknown.status, 404);
    assert.equal(codeOf(unknown.json), ERROR_CODES.INSTALL_VERSION_NOT_FOUND);

    // version 在契约里必填，缺它会被请求体校验拦住，到不了安装器判断，所以补一个。
    const denied = await api(app, "POST", "/api/v1/install/jobs", {
      body: { harness: "cc-haha", version: "1.2.0" },
    });
    assert.equal(denied.status, 400);
    assert.equal(codeOf(denied.json), ERROR_CODES.INSTALL_NOT_ALLOWED);

    const badSlot = await api(app, "POST", "/api/v1/install/jobs", {
      body: { harness: "dsh", version: "1.2.0", slot_id: "Bad_Slot" },
    });
    assert.equal(badSlot.status, 400);
    assert.equal(codeOf(badSlot.json), ERROR_CODES.SLOT_INVALID);
    await app.close();

    const tight = await bootInstall({
      minFreeBytes: 10 ** 12,
      statfsImpl: () => ({ bavail: 1, bsize: 1 }),
    });
    const disk = await api(tight, "POST", "/api/v1/install/jobs", {
      body: { harness: "dsh", version: "1.2.0" },
    });
    assert.equal(disk.status, 409);
    assert.equal(codeOf(disk.json), ERROR_CODES.INSTALL_DISK_SPACE);
    await tight.close();

    const busy = await bootInstall({ spawnImpl: fakeSpawn("hang", "1.2.0", 77) });
    const first = await api(busy, "POST", "/api/v1/install/jobs", {
      body: { harness: "dsh", version: "1.2.0", slot_id: "slot-a" },
    });
    assert.equal(first.status, 202);
    const second = await api(busy, "POST", "/api/v1/install/jobs", {
      body: { harness: "dsh", version: "1.2.0", slot_id: "slot-a" },
    });
    assert.equal(second.status, 409);
    assert.equal(codeOf(second.json), ERROR_CODES.INSTALL_IN_PROGRESS);
    await api(busy, "POST", `/api/v1/install/jobs/${(first.json as { job: InstallJob }).job.id}/cancel`);
    await busy.close();
  });

  it("取消挂起任务，再次取消被拒", async () => {
    const killed: number[] = [];
    const spawnImpl = fakeSpawn("hang", "1.2.0", 12345);
    const app = await bootInstall({
      spawnImpl,
      killTreeImpl: (pid) => {
        killed.push(pid);
        spawnImpl.children[0]?.emit("exit", null);
      },
    });
    const created = await api(app, "POST", "/api/v1/install/jobs", {
      body: { harness: "dsh", version: "1.2.0" },
    });
    const id = (created.json as { job: InstallJob }).job.id;
    await new Promise((resolve) => setTimeout(resolve, 40));
    const cancelled = await api(app, "POST", `/api/v1/install/jobs/${id}/cancel`);
    assert.equal(cancelled.status, 202);
    const done = await waitJob(app, id);
    assert.equal(done.status, "cancelled");
    assert.deepEqual(killed, [12345]);

    const again = await api(app, "POST", `/api/v1/install/jobs/${id}/cancel`);
    assert.equal(again.status, 400);
    assert.equal(codeOf(again.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
    await app.close();
  });

  it("删除槽位：保留目录、purge、被引用、不存在、缺参数", async () => {
    const app = await bootInstall();
    const first = await api(app, "POST", "/api/v1/install/jobs", {
      body: { harness: "dsh", version: "1.2.0", slot_id: "slot-keep" },
    });
    assert.equal((await waitJob(app, (first.json as { job: InstallJob }).job.id)).status, "succeeded");

    const kept = await api(app, "DELETE", "/api/v1/slots/dsh/slot-keep", { body: {} });
    assert.equal(kept.status, 200);
    assert.deepEqual(kept.json, { removed: true, purged: false });
    assert.equal(existsSync(dshSlotRoot(app.dir, "slot-keep")), true);

    const second = await api(app, "POST", "/api/v1/install/jobs", {
      body: { harness: "dsh", version: "1.2.0", slot_id: "slot-drop" },
    });
    assert.equal((await waitJob(app, (second.json as { job: InstallJob }).job.id)).status, "succeeded");
    const purged = await api(app, "DELETE", "/api/v1/slots/dsh/slot-drop", { body: { purge: true } });
    assert.equal(purged.status, 200);
    assert.deepEqual(purged.json, { removed: true, purged: true });
    assert.equal(existsSync(dshSlotRoot(app.dir, "slot-drop")), false);

    const third = await api(app, "POST", "/api/v1/install/jobs", {
      body: { harness: "dsh", version: "1.2.0", slot_id: "slot-used" },
    });
    assert.equal((await waitJob(app, (third.json as { job: InstallJob }).job.id)).status, "succeeded");
    const session = await api(app, "POST", "/api/v1/sessions", {
      body: { harness: "dsh", harness_slot: "slot-used" },
    });
    assert.equal(session.status, 201);
    const inUse = await api(app, "DELETE", "/api/v1/slots/dsh/slot-used", { body: {} });
    assert.equal(inUse.status, 409);
    assert.equal(codeOf(inUse.json), ERROR_CODES.SLOT_IN_USE);

    const missing = await api(app, "DELETE", "/api/v1/slots/dsh/nope", { body: {} });
    assert.equal(missing.status, 404);
    assert.equal(codeOf(missing.json), ERROR_CODES.SLOT_NOT_FOUND);

    const noQuery = await api(app, "GET", "/api/v1/slots");
    assert.equal(noQuery.status, 400);
    assert.equal(codeOf(noQuery.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
    await app.close();
  });

  it("WS 广播安装进度，events 的 head_seq 不动", async () => {
    const app = await bootInstall();
    const ws = new WebSocket(`${app.base.replace("http", "ws")}/ws?token=${TOKEN}&after_seq=0`);
    const jobs: InstallJob[] = [];
    const ready = new Promise<void>((resolve, reject) => {
      ws.on("message", (data) => {
        const parsed = JSON.parse(String(data)) as { type: string; job?: InstallJob };
        if (parsed.type === "ready") resolve();
        if (parsed.type === "install.job" && parsed.job) jobs.push(parsed.job);
      });
      ws.on("error", reject);
    });
    await ready;

    const created = await api(app, "POST", "/api/v1/install/jobs", {
      body: { harness: "dsh", version: "1.2.0" },
    });
    const id = (created.json as { job: InstallJob }).job.id;
    const deadline = Date.now() + 3000;
    while (!jobs.some((job) => job.id === id && job.status === "succeeded")) {
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(jobs.length >= 1);
    assert.equal(jobs.at(-1)?.status, "succeeded");

    const events = await api(app, "GET", "/api/v1/events");
    assert.equal((events.json as { head_seq: number }).head_seq, 0);
    ws.close();
    await app.close();
  });

  it("重启把遗留的 running 任务标成中断", async () => {
    const app = await bootInstall();
    const row: InstallJobRow = {
      id: "job-old",
      harness_id: "dsh",
      version: "1.2.0",
      slot_id: "slot-e",
      status: "running",
      phase: "downloading",
      progress_message: "正在下载",
      created_at: "2026-12-18T00:00:00.000Z",
      started_at: "2026-12-18T00:00:01.000Z",
      ended_at: null,
      error_json: null,
      log_tail_json: "[]",
    };
    app.store.insertInstallJob(row);
    const { dir } = app;
    await app.close();

    const restarted = await createApp({
      ...process.env,
      NEXUSCORE_DATA_DIR: dir,
      NEXUSCORE_PORT: "0",
      NEXUSCORE_AUTH_TOKEN: TOKEN,
    });
    const address = restarted.server.app.server.address();
    if (address === null || typeof address === "string") throw new Error("没绑上端口");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/install/jobs/job-old`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const job = ((await response.json()) as { job: InstallJob }).job;
    assert.equal(job.status, "failed");
    assert.equal(job.error?.code, ERROR_CODES.INSTALL_INTERRUPTED);
    assert.ok(job.ended_at);
    await restarted.close();
  });
});
