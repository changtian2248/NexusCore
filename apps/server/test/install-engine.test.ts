import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { Readable } from "node:stream";
import { after, describe, it } from "node:test";
import type { InstallJob } from "@nexuscore/contracts";
import { ERROR_CODES } from "@nexuscore/contracts";
import { defaultAdapters } from "../src/adapters/index.js";
import { DshAdapter } from "../src/adapters/dsh.js";
import { Store, type InstallJobRow, type SessionRow } from "../src/db.js";
import { HttpError } from "../src/errors.js";
import { CATALOG } from "../src/install/catalog.js";
import { InstallCenter, type InstallDeps, type SpawnedProcess } from "../src/install/engine.js";
import { dshSlotHome, dshSlotRoot, dshSlotsFile, readDshSlots, readSlots, slotHome, slotRoot, writeDshSlots } from "../src/install/slots.js";
import { AdapterRegistry } from "../src/registry.js";

const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "install-engine-"));
  roots.push(dir);
  return dir;
}

after(() => {
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 个别临时目录仍被占用时不让清理拖垮整组。
    }
  }
});

interface FakeFetch {
  (url: string, init?: { signal?: AbortSignal }): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
  calls: string[];
}

function registryBody(versions: string[]): unknown {
  return { "dist-tags": { latest: versions[versions.length - 1] }, versions: Object.fromEntries(versions.map((v) => [v, {}])) };
}

function fakeFetch(versions: string[], fail = false): FakeFetch {
  const calls: string[] = [];
  const impl = (async (url: string) => {
    calls.push(url);
    if (fail) throw new Error("network down");
    return { ok: true, status: 200, json: async () => registryBody(versions) };
  }) as FakeFetch;
  impl.calls = calls;
  return impl;
}

class FakeChild extends EventEmitter implements SpawnedProcess {
  stdout: Readable;
  stderr: Readable;
  pid?: number;
  killed = false;
  constructor(pid?: number) {
    super();
    this.stdout = new Readable({ read() {} });
    this.stderr = new Readable({ read() {} });
    if (pid !== undefined) this.pid = pid;
  }
  kill(): boolean {
    this.killed = true;
    this.emit("exit", null);
    return true;
  }
}

interface SpawnCall {
  command: string;
  args: string[];
  options: { cwd: string; env: NodeJS.ProcessEnv };
}

interface FakeSpawn {
  (
    command: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; stdio: ["ignore", "pipe", "pipe"]; windowsHide: boolean },
  ): SpawnedProcess;
  calls: SpawnCall[];
  children: FakeChild[];
}

/** 假 npm：按最后一个安装 spec 推出包名与版本，在 <prefix>/node_modules/<包名> 下写 package.json 与入口文件。 */
function fakeSpawn(mode: "ok" | "mismatch" | "fail" | "hang", version: string, pid?: number): FakeSpawn {
  const calls: SpawnCall[] = [];
  const children: FakeChild[] = [];
  const impl = ((command: string, args: string[], options: SpawnCall["options"]) => {
    calls.push({ command, args, options });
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
      if (mode === "fail") {
        mkdirSync(prefix, { recursive: true });
        writeFileSync(join(prefix, "half.txt"), "partial");
        child.stderr.push("install failed sk-secret-ABCDEFGH leaked\n");
        child.emit("exit", 1);
        return;
      }
      const dir = join(prefix, "node_modules", ...pkgName.split("/"));
      mkdirSync(join(dir, dirname(entryRel)), { recursive: true });
      writeFileSync(join(dir, entryRel), "");
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: pkgName,
          version: mode === "mismatch" ? "0.0.0-wrong" : version,
          bin: { [shortName]: `./${entryRel.replaceAll("\\", "/")}` },
        }),
      );
      child.emit("exit", 0);
    });
    return child;
  }) as unknown as FakeSpawn;
  impl.calls = calls;
  impl.children = children;
  return impl;
}

function center(
  dir: string,
  overrides: Partial<InstallDeps> = {},
): { store: Store; center: InstallCenter } {
  const store = new Store(dir);
  const registry = new AdapterRegistry();
  for (const adapter of defaultAdapters(dir)) registry.register(adapter);
  const install = new InstallCenter(store, registry, {
    dataDir: dir,
    fetchImpl: fakeFetch(["1.0.0", "1.2.0", "1.10.0"]) as unknown as typeof fetch,
    spawnImpl: fakeSpawn("ok", "1.2.0"),
    statfsImpl: () => ({ bavail: 10_000, bsize: 4096 }),
    killTreeImpl: () => {},
    minFreeBytes: 1024,
    ...overrides,
  });
  return { store, center: install };
}

async function settle(install: InstallCenter, id: string, timeoutMs = 3000): Promise<InstallJob> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = install.getJob(id);
    if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") return job;
    if (Date.now() >= deadline) return job;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function expectHttp(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof HttpError && error.code === code);
}

describe("overview / onboarding", () => {
  it("8 条按目录顺序，未配置时 dsh 无槽位", async () => {
    const dir = tempDir();
    const { store, center: install } = center(dir);
    const overview = await install.overview();
    assert.deepEqual(
      overview.harnesses.map((item) => item.harness_id),
      CATALOG.map((entry) => entry.id),
    );
    const byId = new Map(overview.harnesses.map((item) => [item.harness_id, item]));
    assert.equal(byId.get("mock")!.installable, "builtin");
    assert.equal(byId.get("dsh")!.installable, "one_click");
    assert.equal(byId.get("dsh")!.manual_hint, null);
    for (const id of ["mcode", "claude-code", "codex"]) {
      assert.equal(byId.get(id)!.installable, "one_click");
      assert.equal(byId.get(id)!.manual_hint, null);
    }
    for (const id of ["cc-haha", "antigravity", "hermes"]) {
      assert.equal(byId.get(id)!.installable, "manual");
      assert.ok(byId.get(id)!.manual_hint);
    }
    assert.deepEqual(byId.get("dsh")!.slots, []);
    assert.equal(byId.get("dsh")!.detected_via, "none");
    assert.equal(byId.get("dsh")!.availability, "not_installed");
    assert.equal(overview.onboarding.first_run, true);
    store.close();
  });

  it("写入假槽位后 dsh 变成 slot（已安装，凭据未知）", async () => {
    const dir = tempDir();
    const { store, center: install } = center(dir);
    const id = "dsh-9";
    const root = dshSlotRoot(dir, id);
    mkdirSync(join(root, "node_modules", "@deepseek-ai", "dsh", "lib"), { recursive: true });
    writeFileSync(join(root, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"), "");
    writeFileSync(
      join(root, "node_modules", "@deepseek-ai", "dsh", "package.json"),
      JSON.stringify({ name: "@deepseek-ai/dsh", version: "9.0.0", bin: { dsh: "./lib/bin.js" } }),
    );
    writeDshSlots(dir, [
      { id, root, dshHome: dshSlotHome(dir, id), defaultProfile: "headless", version: "9.0.0" },
    ]);
    const dsh = (await install.overview()).harnesses.find((item) => item.harness_id === "dsh")!;
    assert.equal(dsh.detected_via, "slot");
    assert.equal(dsh.slots.length, 1);
    assert.equal(dsh.slots[0]!.status, "ready");
    store.close();
  });

  it("关闭引导后换一个 InstallCenter 仍是 dismissed", () => {
    const dir = tempDir();
    const { store, center: install } = center(dir);
    assert.deepEqual(install.dismissOnboarding(), { first_run: false, dismissed: true });
    const again = new InstallCenter(store, new AdapterRegistry(), { dataDir: dir });
    assert.deepEqual(again.onboarding(), { first_run: false, dismissed: true });
    store.close();
  });
});

describe("versions", () => {
  it("返回 dist_tags 与降序版本，拒绝非一键与未知执行器", async () => {
    const dir = tempDir();
    const fetchImpl = fakeFetch(["1.0.0", "1.2.0", "1.10.0"]);
    const { store, center: install } = center(dir, { fetchImpl: fetchImpl as unknown as typeof fetch });
    const listed = await install.versions("dsh");
    assert.deepEqual(listed.dist_tags, { latest: "1.10.0" });
    assert.deepEqual(listed.versions, ["1.10.0", "1.2.0", "1.0.0"]);
    await assert.rejects(() => install.versions("cc-haha"), (error: unknown) =>
      error instanceof HttpError && error.code === ERROR_CODES.INSTALL_NOT_ALLOWED,
    );
    await assert.rejects(() => install.versions("ghost"), (error: unknown) =>
      error instanceof HttpError && error.code === ERROR_CODES.HARNESS_NOT_FOUND,
    );
    const mcode = await install.versions("mcode");
    assert.equal(mcode.package, "@minimax-ai/code");
    store.close();
  });

  it("fetch 失败映射为网络错误", async () => {
    const dir = tempDir();
    const { store, center: install } = center(dir, { fetchImpl: fakeFetch([], true) as unknown as typeof fetch });
    await assert.rejects(() => install.versions("dsh"), (error: unknown) =>
      error instanceof HttpError && error.code === ERROR_CODES.INSTALL_NETWORK,
    );
    store.close();
  });
});

describe("createJob", () => {
  it("假 npm 成功后槽位落盘且适配器读得到", async () => {
    const dir = tempDir();
    const spawnImpl = fakeSpawn("ok", "1.2.0");
    const { store, center: install } = center(dir, { spawnImpl });
    const seen: InstallJob[] = [];
    install.subscribe((job) => seen.push(job));
    const created = await install.createJob({ harness: "dsh", version: "1.2.0" });
    assert.equal(created.status, "queued");
    const done = await settle(install, created.id);
    assert.equal(done.status, "succeeded");
    assert.equal(done.phase, "done");

    const records = readDshSlots(dir);
    assert.equal(records.length, 1);
    const record = records[0]!;
    assert.equal(record.id, "dsh-1.2.0");
    assert.equal(record.root, dshSlotRoot(dir, record.id));
    assert.equal(record.dshHome, dshSlotHome(dir, record.id));
    assert.equal(record.defaultProfile, "headless");
    assert.equal(record.version, "1.2.0");
    assert.deepEqual(record.source, { kind: "npm", package: "@deepseek-ai/dsh", spec: "@deepseek-ai/dsh@1.2.0" });
    assert.ok(record.installedAt);

    const slots = install.listSlots("dsh");
    assert.equal(slots.length, 1);
    assert.equal(slots[0]!.status, "ready");
    const descriptor = await new DshAdapter({ dataDir: dir }).describe();
    assert.equal(descriptor.availability, "not_configured"); // A1：槽位在，凭据未知
    assert.equal(descriptor.version, "1.2.0");

    const phases = seen.map((job) => job.phase);
    assert.ok(phases.includes("downloading"));
    assert.ok(phases.includes("verifying"));
    assert.ok(phases.includes("registering"));
    assert.ok(phases.includes("done"));
    const args = spawnImpl.calls[0]!.args;
    assert.ok(args.includes("--prefix"));
    assert.equal(args[args.indexOf("--prefix") + 1], dshSlotRoot(dir, record.id));
    assert.ok(args.includes("--ignore-scripts"));
    assert.ok(args.includes("@deepseek-ai/dsh@1.2.0"));
    assert.equal(spawnImpl.calls[0]!.options.env["npm_config_cache"], join(dir, "cache", "npm"));
    store.close();
  });

  it("版本、槽位、磁盘校验都不触达 npm", async () => {
    const dir = tempDir();
    const spawnImpl = fakeSpawn("ok", "1.2.0");
    const fetchImpl = fakeFetch(["1.2.0"]);
    const { store, center: install } = center(dir, {
      spawnImpl,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await assert.rejects(() => install.createJob({ harness: "dsh", version: "9.9.9" }), (error: unknown) =>
      error instanceof HttpError && error.code === ERROR_CODES.INSTALL_VERSION_NOT_FOUND,
    );
    assert.equal(spawnImpl.calls.length, 0);
    const before = fetchImpl.calls.length;
    await assert.rejects(() => install.createJob({ harness: "dsh", version: "../x" }), (error: unknown) =>
      error instanceof HttpError && error.code === ERROR_CODES.INSTALL_VERSION_NOT_FOUND,
    );
    assert.equal(fetchImpl.calls.length, before);
    await assert.rejects(() => install.createJob({ harness: "cc-haha", version: "1.2.0" }), (error: unknown) =>
      error instanceof HttpError && error.code === ERROR_CODES.INSTALL_NOT_ALLOWED,
    );
    assert.equal(fetchImpl.calls.length, before);
    await assert.rejects(
      () => install.createJob({ harness: "dsh", version: "1.2.0", slot_id: "Bad_Slot" }),
      (error: unknown) => error instanceof HttpError && error.code === ERROR_CODES.SLOT_INVALID,
    );
    writeDshSlots(dir, [
      { id: "taken", root: dshSlotRoot(dir, "taken"), dshHome: dshSlotHome(dir, "taken"), defaultProfile: "headless", version: "1.2.0" },
    ]);
    await assert.rejects(
      () => install.createJob({ harness: "dsh", version: "1.2.0", slot_id: "taken" }),
      (error: unknown) => error instanceof HttpError && error.code === ERROR_CODES.SLOT_INVALID,
    );
    store.close();
  });

  it("不传槽位连续安装自动加 -2", async () => {
    const dir = tempDir();
    const { store, center: install } = center(dir, { spawnImpl: fakeSpawn("ok", "1.2.0") });
    const first = await install.createJob({ harness: "dsh", version: "1.2.0" });
    assert.equal((await settle(install, first.id)).status, "succeeded");
    const second = await install.createJob({ harness: "dsh", version: "1.2.0" });
    assert.equal(second.slot_id, "dsh-1.2.0-2");
    assert.equal((await settle(install, second.id)).status, "succeeded");
    store.close();
  });

  it("磁盘不足直接拒绝", async () => {
    const dir = tempDir();
    const spawnImpl = fakeSpawn("ok", "1.2.0");
    const { store, center: install } = center(dir, {
      spawnImpl,
      statfsImpl: () => ({ bavail: 1, bsize: 1 }),
      minFreeBytes: 10 ** 12,
    });
    await assert.rejects(() => install.createJob({ harness: "dsh", version: "1.2.0" }), (error: unknown) =>
      error instanceof HttpError && error.code === ERROR_CODES.INSTALL_DISK_SPACE,
    );
    assert.equal(spawnImpl.calls.length, 0);
    store.close();
  });

  it("同一槽位并发安装被拒绝", async () => {
    const dir = tempDir();
    const spawnImpl = fakeSpawn("hang", "1.2.0");
    const { store, center: install } = center(dir, { spawnImpl });
    const first = await install.createJob({ harness: "dsh", version: "1.2.0", slot_id: "slot-a" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await assert.rejects(
      () => install.createJob({ harness: "dsh", version: "1.2.0", slot_id: "slot-a" }),
      (error: unknown) => error instanceof HttpError && error.code === ERROR_CODES.INSTALL_IN_PROGRESS,
    );
    const cancelled = await install.cancel(first.id);
    assert.equal(cancelled.status, "cancelled");
    spawnImpl.children[0]!.stdout.destroy();
    spawnImpl.children[0]!.stderr.destroy();
    store.close();
  });
});

describe("失败、取消与恢复", () => {
  it("npm 失败时脱敏、不留槽位、清掉半成品", async () => {
    const dir = tempDir();
    const { store, center: install } = center(dir, { spawnImpl: fakeSpawn("fail", "1.2.0") });
    const created = await install.createJob({ harness: "dsh", version: "1.2.0", slot_id: "slot-b" });
    const done = await settle(install, created.id);
    assert.equal(done.status, "failed");
    assert.equal(done.error?.code, ERROR_CODES.INSTALL_NPM_FAILED);
    assert.equal(done.error!.message.includes("sk-secret"), false);
    assert.match(done.error!.message, /\*\*\*/);
    assert.ok(done.log_tail.length <= 20);
    assert.ok(done.log_tail.every((line) => !line.includes("sk-secret")));
    assert.equal(readDshSlots(dir).length, 0);
    assert.equal(existsSync(dshSlotRoot(dir, "slot-b")), false);
    assert.equal(existsSync(dshSlotHome(dir, "slot-b")), false);
    store.close();
  });

  it("包版本对不上按失败处理", async () => {
    const dir = tempDir();
    const { store, center: install } = center(dir, { spawnImpl: fakeSpawn("mismatch", "1.2.0") });
    const created = await install.createJob({ harness: "dsh", version: "1.2.0", slot_id: "slot-c" });
    const done = await settle(install, created.id);
    assert.equal(done.status, "failed");
    assert.equal(done.error?.code, ERROR_CODES.INSTALL_NPM_FAILED);
    assert.equal(readDshSlots(dir).length, 0);
    assert.equal(existsSync(dshSlotRoot(dir, "slot-c")), false);
    store.close();
  });

  it("取消挂起任务会走注入的杀进程并清理", async () => {
    const dir = tempDir();
    const killed: number[] = [];
    const spawnImpl = fakeSpawn("hang", "1.2.0", 12345);
    const { store, center: install } = center(dir, {
      spawnImpl,
      killTreeImpl: (pid) => {
        killed.push(pid);
      },
    });
    const created = await install.createJob({ harness: "dsh", version: "1.2.0", slot_id: "slot-d" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const cancelled = await install.cancel(created.id);
    assert.equal(cancelled.status, "cancelled");
    assert.deepEqual(killed, [12345]);
    assert.equal(spawnImpl.children[0]!.killed, true);
    assert.equal(readDshSlots(dir).length, 0);
    assert.equal(existsSync(dshSlotRoot(dir, "slot-d")), false);
    await assert.rejects(() => install.cancel(created.id), (error: unknown) =>
      error instanceof HttpError && error.code === ERROR_CODES.VALIDATION_INVALID_REQUEST,
    );
    spawnImpl.children[0]!.stdout.destroy();
    spawnImpl.children[0]!.stderr.destroy();
    store.close();
  });

  it("重启恢复把进行中的任务标成中断", () => {
    const dir = tempDir();
    const { store, center: install } = center(dir);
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
    store.insertInstallJob(row);
    install.recover();
    const job = install.getJob("job-old");
    assert.equal(job.status, "failed");
    assert.equal(job.error?.code, ERROR_CODES.INSTALL_INTERRUPTED);
    assert.ok(job.ended_at);
    store.close();
  });
});

describe("槽位删除", () => {
  it("无引用可清、有引用拒绝、不存在 404", () => {
    const dir = tempDir();
    const { store, center: install } = center(dir);
    for (const id of ["keep", "drop"]) {
      const root = dshSlotRoot(dir, id);
      mkdirSync(root, { recursive: true });
      mkdirSync(dshSlotHome(dir, id), { recursive: true });
    }
    writeDshSlots(dir, [
      { id: "keep", root: dshSlotRoot(dir, "keep"), dshHome: dshSlotHome(dir, "keep"), defaultProfile: "headless", version: "1.0.0" },
      { id: "drop", root: dshSlotRoot(dir, "drop"), dshHome: dshSlotHome(dir, "drop"), defaultProfile: "headless", version: "1.0.0" },
    ]);
    const removed = install.deleteSlot("dsh", "drop", true);
    assert.deepEqual(removed, { removed: true, purged: true });
    assert.deepEqual(readDshSlots(dir).map((record) => record.id), ["keep"]);
    assert.equal(existsSync(dshSlotRoot(dir, "drop")), false);
    assert.equal(existsSync(dshSlotHome(dir, "drop")), false);

    const now = "2026-12-18T00:00:00.000Z";
    const session: SessionRow = {
      id: "sess-1",
      title: "t",
      harness: "dsh",
      harness_locked: 0,
      harness_session_id: null,
      harness_slot: "keep",
      harness_profile: null,
      model: null,
      effort: null,
      permission_mode: null,
      workspace_path: null,
      status: "idle",
      adapter_protocol_version: 1,
      created_at: now,
      updated_at: now,
    };
    store.insertSession(session);
    expectHttp(() => install.deleteSlot("dsh", "keep", false), ERROR_CODES.SLOT_IN_USE);
    expectHttp(() => install.deleteSlot("dsh", "missing", false), ERROR_CODES.SLOT_NOT_FOUND);
    assert.deepEqual(install.listSlots("mcode"), []);
    assert.equal(JSON.parse(readFileSync(dshSlotsFile(dir), "utf8")).slots.length, 1);
    store.close();
  });
});

describe("多执行器一键安装", () => {
  it("mcode 安装成功并落到通用槽位", async () => {
    const dir = tempDir();
    const spawnImpl = fakeSpawn("ok", "1.2.0");
    const { store, center: install } = center(dir, { spawnImpl });
    const created = await install.createJob({ harness: "mcode", version: "1.2.0" });
    const done = await settle(install, created.id);
    assert.equal(done.status, "succeeded");

    const records = readSlots(dir, "mcode");
    assert.equal(records.length, 1);
    const record = records[0]!;
    assert.equal(record.id, "mcode-1.2.0");
    assert.equal(record.root, slotRoot(dir, "mcode", record.id));
    assert.equal(record.home, slotHome(dir, "mcode", record.id));
    assert.equal(record.defaultProfile, "");
    assert.deepEqual(record.source, {
      kind: "npm",
      package: "@minimax-ai/code",
      spec: "@minimax-ai/code@1.2.0",
    });

    const slots = install.listSlots("mcode");
    assert.equal(slots.length, 1);
    assert.equal(slots[0]!.status, "ready");
    assert.equal(slots[0]!.version, "1.2.0");

    const raw = readFileSync(join(dir, "harness", "mcode", "slots.json"), "utf8");
    assert.ok(raw.includes("\"home\""));
    assert.equal(raw.includes("dsh_home"), false);

    const mcode = (await install.overview()).harnesses.find((item) => item.harness_id === "mcode")!;
    assert.equal(mcode.detected_via, "slot");
    assert.equal(mcode.slots.length, 1);

    const args = spawnImpl.calls[0]!.args;
    assert.ok(args.includes("--prefix"));
    assert.equal(args[args.indexOf("--prefix") + 1], slotRoot(dir, "mcode", record.id));
    assert.ok(args.includes("--ignore-scripts"));
    assert.ok(args.includes("@minimax-ai/code@1.2.0"));
    store.close();
  });

  it("claude-code 与 codex 安装成功", async () => {
    const dir = tempDir();
    const { store, center: install } = center(dir, { spawnImpl: fakeSpawn("ok", "1.2.0") });
    for (const [harness, id, pkg] of [
      ["claude-code", "claude-code-1.2.0", "@anthropic-ai/claude-code"],
      ["codex", "codex-1.2.0", "@openai/codex"],
    ] as const) {
      const created = await install.createJob({ harness, version: "1.2.0" });
      assert.equal((await settle(install, created.id)).status, "succeeded");
      const records = readSlots(dir, harness);
      assert.equal(records.length, 1);
      assert.equal(records[0]!.id, id);
      assert.equal(records[0]!.source?.package, pkg);
      const slots = install.listSlots(harness);
      assert.equal(slots.length, 1);
      assert.equal(slots[0]!.status, "ready");
    }
    store.close();
  });

  it("mcode 包版本对不上按失败处理且不留槽位", async () => {
    const dir = tempDir();
    const { store, center: install } = center(dir, { spawnImpl: fakeSpawn("mismatch", "1.2.0") });
    const created = await install.createJob({ harness: "mcode", version: "1.2.0" });
    const done = await settle(install, created.id);
    assert.equal(done.status, "failed");
    assert.equal(done.error?.code, ERROR_CODES.INSTALL_NPM_FAILED);
    assert.equal(readSlots(dir, "mcode").length, 0);
    assert.deepEqual(install.listSlots("mcode"), []);
    store.close();
  });

  it("mcode 槽位可删除，非托管执行器报 SLOT_NOT_FOUND", async () => {
    const dir = tempDir();
    const { store, center: install } = center(dir, { spawnImpl: fakeSpawn("ok", "1.2.0") });
    const created = await install.createJob({ harness: "mcode", version: "1.2.0" });
    assert.equal((await settle(install, created.id)).status, "succeeded");
    const id = readSlots(dir, "mcode")[0]!.id;
    assert.deepEqual(install.deleteSlot("mcode", id, true), { removed: true, purged: true });
    assert.equal(existsSync(slotRoot(dir, "mcode", id)), false);
    assert.deepEqual(install.listSlots("mcode"), []);
    expectHttp(() => install.deleteSlot("cc-haha", "x", false), ERROR_CODES.SLOT_NOT_FOUND);
    store.close();
  });
});

