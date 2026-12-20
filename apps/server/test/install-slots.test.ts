import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES } from "@nexuscore/contracts";
import { DshAdapter } from "../src/adapters/dsh.js";
import { CATALOG, catalogEntry, detectVia, isRecommended } from "../src/install/catalog.js";
import {
  SLOT_ID_RE,
  allocateSlotId,
  allocateSlotIdFor,
  assertManagedPath,
  checkNpmPackage,
  dirSize,
  dshSlotHome,
  dshSlotsFile,
  inspectSlot,
  inspectSlotFor,
  listSlots,
  readDshSlots,
  readSlots,
  removeManagedDir,
  slotHome,
  slotRoot,
  slotsFile,
  writeDshSlots,
  writeSlots,
  type DshSlotRecord,
  type SlotRecord,
} from "../src/install/slots.js";
import { HttpError } from "../src/errors.js";
import { resolveLocalized } from "@nexuscore/contracts";

const roots: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function record(overrides: Partial<DshSlotRecord> = {}): DshSlotRecord {
  return {
    id: "dsh-1",
    root: "C:/slots/dsh-1",
    dshHome: "C:/homes/dsh-1",
    defaultProfile: "headless",
    version: "0.3.0",
    ...overrides,
  };
}

describe("readDshSlots / writeDshSlots", () => {
  it("往返一致且落盘为 snake_case", () => {
    const dataDir = tempDir("slots-round-");
    const slots = [
      record({
        label: "主力",
        source: { kind: "npm", package: "@deepseek-ai/dsh", spec: "@deepseek-ai/dsh@0.3.0" },
        installedAt: "2026-12-18T00:00:00.000Z",
      }),
      record({ id: "bare" }),
    ];
    writeDshSlots(dataDir, slots);

    const raw = JSON.parse(readFileSync(dshSlotsFile(dataDir), "utf8")) as {
      slots: Record<string, unknown>[];
    };
    assert.deepEqual(Object.keys(raw.slots[0]!), [
      "id",
      "root",
      "dsh_home",
      "label",
      "default_profile",
      "version",
      "source",
      "installed_at",
    ]);
    assert.equal("dshHome" in raw.slots[0]!, false);
    assert.deepEqual(Object.keys(raw.slots[1]!), ["id", "root", "dsh_home", "default_profile", "version"]);

    assert.deepEqual(readDshSlots(dataDir), slots);
  });

  it("文件缺失、坏 JSON、slots 非数组都返回空数组", () => {
    const missing = tempDir("slots-missing-");
    assert.deepEqual(readDshSlots(missing), []);

    const broken = tempDir("slots-broken-");
    mkdirSync(join(broken, "harness", "dsh"), { recursive: true });
    writeFileSync(dshSlotsFile(broken), "{not json", "utf8");
    assert.deepEqual(readDshSlots(broken), []);

    const shape = tempDir("slots-shape-");
    mkdirSync(join(shape, "harness", "dsh"), { recursive: true });
    writeFileSync(dshSlotsFile(shape), JSON.stringify({ slots: { id: "x" } }), "utf8");
    assert.deepEqual(readDshSlots(shape), []);
  });

  it("容忍未知字段，缺 id/root 的条目跳过，缺 dsh_home 兜底", () => {
    const dataDir = tempDir("slots-loose-");
    mkdirSync(join(dataDir, "harness", "dsh"), { recursive: true });
    writeFileSync(
      dshSlotsFile(dataDir),
      JSON.stringify({
        slots: [
          { id: "ok", root: "R", extra: 1, default_profile: "headless", version: "1" },
          { id: "", root: "R" },
          { root: "R" },
          { id: "no-root" },
          "junk",
        ],
      }),
      "utf8",
    );
    assert.deepEqual(readDshSlots(dataDir), [
      { id: "ok", root: "R", dshHome: dshSlotHome(dataDir, "ok"), defaultProfile: "headless", version: "1" },
    ]);
  });
});

describe("allocateSlotId", () => {
  it("显式合法 id 通过，非法字符或已存在抛 NXC-SLOT-INVALID", () => {
    assert.equal(allocateSlotId([], "1.0.0", "my.slot_2"), "my.slot_2");
    assert.equal(SLOT_ID_RE.test("my.slot_2"), true);

    for (const bad of ["", "A", "-x", "含中文", "a".repeat(50)]) {
      assert.throws(() => allocateSlotId([], "1.0.0", bad), (error: unknown) => {
        assert.ok(error instanceof HttpError);
        assert.equal(error.code, ERROR_CODES.SLOT_INVALID);
        return true;
      });
    }
    assert.throws(() => allocateSlotId(["taken"], "1.0.0", "taken"), (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.code, ERROR_CODES.SLOT_INVALID);
      return true;
    });
  });

  it("缺省生成 dsh-<version>，+ 转 -，冲突依次 -2、-3", () => {
    assert.equal(allocateSlotId([], "1.2.3+build.4"), "dsh-1.2.3-build.4");
    assert.equal(allocateSlotId(["dsh-1.0.0"], "1.0.0"), "dsh-1.0.0-2");
    assert.equal(allocateSlotId(["dsh-1.0.0", "dsh-1.0.0-2"], "1.0.0"), "dsh-1.0.0-3");
    assert.throws(() => allocateSlotId([], ""), (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.code, ERROR_CODES.SLOT_INVALID);
      return true;
    });
  });
});

function fakePackage(root: string, version: string): void {
  const pkgDir = join(root, "node_modules", "@deepseek-ai", "dsh");
  mkdirSync(join(pkgDir, "lib"), { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: "@deepseek-ai/dsh", version, bin: { dsh: "lib/bin.js" } }),
    "utf8",
  );
  writeFileSync(join(pkgDir, "lib", "bin.js"), "#!/usr/bin/env node\n", "utf8");
}

describe("inspectSlot", () => {
  it("假包可读为 ready，版本取包内，size_bytes 为数字", () => {
    const dataDir = tempDir("inspect-ready-");
    const root = join(dataDir, "harness", "dsh", "slots", "s1");
    fakePackage(root, "9.9.9");
    const info = inspectSlot(dataDir, record({ id: "s1", root, version: "0.0.1", dshHome: "" }));
    assert.equal(info.status, "ready");
    assert.equal(info.harness_id, "dsh");
    assert.equal(info.version, "9.9.9");
    assert.equal(info.home, null);
    assert.equal(info.label, null);
    assert.equal(typeof info.size_bytes, "number");
    assert.ok((info.size_bytes ?? 0) > 0);
    assert.equal(dirSize(root), info.size_bytes);
  });

  it("托管目录里包缺失为 unusable，非托管且不可读为 unknown", () => {
    const dataDir = tempDir("inspect-bad-");
    const managed = join(dataDir, "harness", "dsh", "slots", "gone");
    mkdirSync(managed, { recursive: true });
    const unusable = inspectSlot(dataDir, record({ root: managed, version: "1.2.3" }));
    assert.equal(unusable.status, "unusable");
    assert.equal(unusable.version, "1.2.3");
    assert.equal(unusable.size_bytes, 0);

    const outside = inspectSlot(dataDir, record({ root: join(dataDir, "not-here"), version: "" }));
    assert.equal(outside.status, "unknown");
    assert.equal(outside.version, null);
    assert.equal(outside.size_bytes, null);
  });
});

describe("assertManagedPath / removeManagedDir", () => {
  it("托管子目录通过，越界、绝对外路径、harness 根本身都抛 NXC-SLOT-INVALID", () => {
    const dataDir = tempDir("managed-");
    assert.doesNotThrow(() => assertManagedPath(dataDir, join(dataDir, "harness", "dsh", "slots", "x")));

    for (const target of [join(dataDir, "harness", "..", "evil"), join(dataDir, "outside"), join(dataDir, "harness")]) {
      assert.throws(() => assertManagedPath(dataDir, target), (error: unknown) => {
        assert.ok(error instanceof HttpError);
        assert.equal(error.code, ERROR_CODES.SLOT_INVALID);
        return true;
      });
    }
  });

  it("删除托管子目录，拒绝越界且不碰外部文件", () => {
    const dataDir = tempDir("rm-managed-");
    const target = join(dataDir, "harness", "dsh", "slots", "x");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "a.txt"), "hi", "utf8");
    assert.equal(removeManagedDir(dataDir, target), true);
    assert.throws(() => readFileSync(join(target, "a.txt")));

    const external = join(dataDir, "keep.txt");
    writeFileSync(external, "stay", "utf8");
    assert.throws(() => removeManagedDir(dataDir, external), (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.code, ERROR_CODES.SLOT_INVALID);
      return true;
    });
    assert.equal(readFileSync(external, "utf8"), "stay");
    assert.equal(removeManagedDir(dataDir, join(dataDir, "harness", "nope")), false);
  });
});

describe("CATALOG", () => {
  it("8 条顺序、id、installable、source、npmPackage、installer 正确", () => {
    assert.deepEqual(
      CATALOG.map((entry) => entry.id),
      ["mock", "dsh", "mcode", "claude-code", "codex", "cc-haha", "antigravity", "hermes"],
    );
    assert.deepEqual(
      CATALOG.map((entry) => entry.installable),
      ["builtin", "one_click", "one_click", "one_click", "one_click", "manual", "manual", "manual"],
    );
    assert.equal(catalogEntry("dsh")?.npmPackage, "@deepseek-ai/dsh");
    assert.equal(catalogEntry("mcode")?.npmPackage, "@minimax-ai/code");
    assert.equal(catalogEntry("claude-code")?.npmPackage, "@anthropic-ai/claude-code");
    assert.equal(catalogEntry("codex")?.npmPackage, "@openai/codex");
    assert.deepEqual(
      CATALOG.map((entry) => entry.npmPackage),
      [null, "@deepseek-ai/dsh", "@minimax-ai/code", "@anthropic-ai/claude-code", "@openai/codex", null, null, null],
    );
    assert.deepEqual(
      CATALOG.map((entry) => entry.installer),
      [null, "dsh", "mcode", "claude-code", "codex", null, null, null],
    );
    assert.equal(catalogEntry("mock")?.source?.kind, "builtin");
    assert.equal(catalogEntry("cc-haha")?.source?.kind, "manual");
    assert.match(resolveLocalized(catalogEntry("cc-haha")?.manualHint ?? null, "zh-CN") ?? "", /不自动下载/);
    assert.match(resolveLocalized(catalogEntry("antigravity")?.manualHint ?? null, "zh-CN") ?? "", /antigravity\.google\.com\/appeal/);
    assert.match(resolveLocalized(catalogEntry("hermes")?.manualHint ?? null, "zh-CN") ?? "", /harness\/hermes\/config\.json/);
    assert.equal(catalogEntry("mcode")?.hasConfig, true);
    assert.equal(catalogEntry("nope"), undefined);
  });

  it("detectVia 覆盖五个分支，isRecommended 按口径", () => {
    const none = { hasConfigFile: false, slotCount: 0 };
    const entry = (id: string) => catalogEntry(id)!;
    assert.equal(detectVia(entry("mock"), { installed: false, availability: "ready" }, none), "builtin");
    assert.equal(detectVia(entry("dsh"), { installed: true, availability: "ready" }, { hasConfigFile: false, slotCount: 2 }), "slot");
    assert.equal(detectVia(entry("dsh"), { installed: false, availability: "not_configured" }, none), "none");
    assert.equal(detectVia(entry("antigravity"), { installed: true, availability: "ready" }, { hasConfigFile: true, slotCount: 0 }), "config");
    assert.equal(detectVia(entry("antigravity"), { installed: true, availability: "ready" }, none), "path");
    assert.equal(detectVia(entry("antigravity"), { installed: false, availability: "not_configured" }, none), "none");
    assert.equal(detectVia(entry("mcode"), { installed: true, availability: "ready" }, { hasConfigFile: true, slotCount: 0 }), "config");
    assert.equal(detectVia(entry("mcode"), { installed: true, availability: "ready" }, { hasConfigFile: false, slotCount: 2 }), "slot");
    assert.equal(detectVia(entry("codex"), { installed: true, availability: "ready" }, none), "global_npm");
    assert.equal(detectVia(entry("hermes"), { installed: false, availability: "not_configured" }, none), "none");

    // A1/BUG-A1-2：mock 永远不推荐，没装的 dsh 不推荐，自报 ready 没证据也不推荐。
    assert.equal(isRecommended(entry("mock"), { availability: "simulated" }), false);
    assert.equal(isRecommended(entry("dsh"), { availability: "not_installed" }), false);
    assert.equal(isRecommended(entry("codex"), { availability: "unverified" }), false);
    assert.equal(isRecommended(entry("hermes"), { availability: "not_configured" }), false);
    assert.equal(
      isRecommended(entry("codex"), {
        availability: "ready",
        kind: "real",
        install_state: "configured",
        verification: {
          level: "e2e_verified",
          verified_at: "2026-12-20",
          harness_version: "1.0.0",
          evidence: "docs/evidence/codex/example",
          historical_note: null,
        },
      }),
      true,
    );
  });
});

describe("与 DshAdapter 兼容", () => {
  it("writeDshSlots 写出的槽位能被 DshAdapter.describe 认成已安装槽位（凭据未知，不 ready）", async () => {
    const dataDir = tempDir("compat-");
    const id = "dsh-0.3.0-rc.4";
    const root = join(dataDir, "harness", "dsh", "slots", id);
    fakePackage(root, "0.3.0-rc.4");
    const headless = join(root, "node_modules", "@deepseek-ai", "dsh-headless");
    mkdirSync(join(headless, "lib"), { recursive: true });
    writeFileSync(join(headless, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-headless" }), "utf8");
    writeFileSync(join(headless, "lib", "startup.js"), 'flags: ["--json", "--session-id"]\n', "utf8");

    writeDshSlots(dataDir, [
      record({
        id,
        root,
        dshHome: dshSlotHome(dataDir, id),
        version: "0.3.0-rc.4",
        source: { kind: "npm", package: "@deepseek-ai/dsh", spec: "@deepseek-ai/dsh@0.3.0-rc.4" },
        installedAt: "2026-12-18T00:00:00.000Z",
      }),
    ]);

    const descriptor = await new DshAdapter({ dataDir }).describe();
    assert.equal(descriptor.availability, "not_configured");
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.version, "0.3.0-rc.4");
  });
});

function slotRecord(overrides: Partial<SlotRecord> = {}): SlotRecord {
  return {
    id: "mcode-1",
    root: "C:/slots/mcode-1",
    home: "C:/homes/mcode-1",
    defaultProfile: "default",
    version: "1.0.0",
    ...overrides,
  };
}

describe("通用槽位路径与读写", () => {
  it("slotsFile/slotRoot/slotHome 按 harness 生成路径", () => {
    const dataDir = tempDir("gen-path-");
    assert.equal(slotsFile(dataDir, "mcode"), join(dataDir, "harness", "mcode", "slots.json"));
    assert.equal(slotRoot(dataDir, "claude-code", "s1"), join(dataDir, "harness", "claude-code", "slots", "s1"));
    assert.equal(slotHome(dataDir, "codex", "s1"), join(dataDir, "harness", "codex", "homes", "s1"));
    assert.equal(slotsFile(dataDir, "dsh"), dshSlotsFile(dataDir));
    assert.equal(slotHome(dataDir, "dsh", "s1"), dshSlotHome(dataDir, "s1"));
  });

  it("mcode 落盘为 home，dsh 落盘为 dsh_home，往返一致", () => {
    const dataDir = tempDir("gen-round-");
    const mcode = slotRecord({ id: "mcode-1.0.0", label: "主力", installedAt: "2026-12-18T00:00:00.000Z" });
    writeSlots(dataDir, "mcode", [mcode]);
    const raw = JSON.parse(readFileSync(slotsFile(dataDir, "mcode"), "utf8")) as {
      slots: Record<string, unknown>[];
    };
    assert.deepEqual(Object.keys(raw.slots[0]!), [
      "id",
      "root",
      "home",
      "label",
      "default_profile",
      "version",
      "installed_at",
    ]);
    assert.equal("dsh_home" in raw.slots[0]!, false);
    assert.deepEqual(readSlots(dataDir, "mcode"), [mcode]);

    const dsh: SlotRecord = { id: "dsh-1", root: "R", home: "H", defaultProfile: "headless", version: "0.3.0" };
    writeSlots(dataDir, "dsh", [dsh]);
    const rawDsh = JSON.parse(readFileSync(dshSlotsFile(dataDir), "utf8")) as { slots: Record<string, unknown>[] };
    assert.equal(rawDsh.slots[0]!["dsh_home"], "H");
    assert.equal("home" in rawDsh.slots[0]!, false);
    assert.deepEqual(readSlots(dataDir, "dsh"), [dsh]);
    assert.deepEqual(readDshSlots(dataDir), [
      { id: "dsh-1", root: "R", dshHome: "H", defaultProfile: "headless", version: "0.3.0" },
    ]);
  });

  it("坏 JSON / 缺失 / slots 非数组返回空数组；缺 id/root 跳过；缺 home 兜底；harness 不合法返回空数组", () => {
    assert.deepEqual(readSlots(tempDir("gen-missing-"), "mcode"), []);

    const broken = tempDir("gen-broken-");
    mkdirSync(join(broken, "harness", "mcode"), { recursive: true });
    writeFileSync(slotsFile(broken, "mcode"), "{not json", "utf8");
    assert.deepEqual(readSlots(broken, "mcode"), []);

    const shape = tempDir("gen-shape-");
    mkdirSync(join(shape, "harness", "mcode"), { recursive: true });
    writeFileSync(slotsFile(shape, "mcode"), JSON.stringify({ slots: 3 }), "utf8");
    assert.deepEqual(readSlots(shape, "mcode"), []);

    const loose = tempDir("gen-loose-");
    mkdirSync(join(loose, "harness", "mcode"), { recursive: true });
    writeFileSync(
      slotsFile(loose, "mcode"),
      JSON.stringify({
        slots: [
          { id: "ok", root: "R", extra: 1, default_profile: "p", version: "1" },
          { id: "", root: "R" },
          { root: "R" },
          { id: "no-root" },
          "junk",
        ],
      }),
      "utf8",
    );
    assert.deepEqual(readSlots(loose, "mcode"), [
      { id: "ok", root: "R", home: slotHome(loose, "mcode", "ok"), defaultProfile: "p", version: "1" },
    ]);

    assert.deepEqual(readSlots(loose, "Bad_Harness"), []);
    assert.throws(() => writeSlots(loose, "Bad_Harness", []), (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.code, ERROR_CODES.SLOT_INVALID);
      return true;
    });
  });
});

describe("allocateSlotIdFor", () => {
  it("默认前缀为 <harness>-<version>，冲突依次 -2，显式合法通过，非法/重复抛 NXC-SLOT-INVALID", () => {
    assert.equal(allocateSlotIdFor("mcode", [], "1.2.0"), "mcode-1.2.0");
    assert.equal(allocateSlotIdFor("dsh", [], "0.3.0"), "dsh-0.3.0");
    assert.equal(allocateSlotIdFor("codex", [], "0.177.4"), "codex-0.177.4");
    assert.equal(allocateSlotIdFor("claude-code", ["claude-code-1.0.0"], "1.0.0"), "claude-code-1.0.0-2");
    assert.equal(allocateSlotIdFor("mcode", [], "1.0.0", "my.slot_2"), "my.slot_2");

    for (const bad of ["", "A", "-x", "含中文"]) {
      assert.throws(() => allocateSlotIdFor("mcode", [], "1.0.0", bad), (error: unknown) => {
        assert.ok(error instanceof HttpError);
        assert.equal(error.code, ERROR_CODES.SLOT_INVALID);
        return true;
      });
    }
    assert.throws(() => allocateSlotIdFor("mcode", ["taken"], "1.0.0", "taken"), (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.code, ERROR_CODES.SLOT_INVALID);
      return true;
    });
  });
});

function fakeNpmPackage(root: string, pkgName: string, version: string, bin: unknown, writeBin = true): string {
  const pkgDir = join(root, "node_modules", ...pkgName.split("/"));
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: pkgName, version, bin }), "utf8");
  const rel = typeof bin === "string" ? bin : isPlainObject(bin) ? (Object.values(bin)[0] as string) : "cli.js";
  if (writeBin) {
    mkdirSync(dirname(join(pkgDir, rel)), { recursive: true });
    writeFileSync(join(pkgDir, rel), "#!/usr/bin/env node\n", "utf8");
  }
  return pkgDir;
}

function isPlainObject(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("checkNpmPackage", () => {
  it("假包通过并返回 binPath；版本不符 / 缺入口 / name 不符 / 越界 bin 返回 null", () => {
    const root = tempDir("npm-ok-");
    const pkgDir = fakeNpmPackage(root, "@minimax-ai/code", "0.8.8", { mcode: "./cli.js" });
    const ok = checkNpmPackage(root, "@minimax-ai/code", "0.8.8");
    assert.deepEqual(ok, { name: "@minimax-ai/code", version: "0.8.8", binPath: join(pkgDir, "cli.js") });
    assert.equal(checkNpmPackage(root, "@minimax-ai/code", "9.9.9"), null);
    assert.equal(checkNpmPackage(root, "@minimax-ai/other"), null);

    const noBin = tempDir("npm-nobin-");
    fakeNpmPackage(noBin, "@minimax-ai/code", "0.8.8", { mcode: "./cli.js" }, false);
    assert.equal(checkNpmPackage(noBin, "@minimax-ai/code"), null);

    const strBin = tempDir("npm-strbin-");
    const strDir = fakeNpmPackage(strBin, "@openai/codex", "0.177.4", "bin/codex.js");
    assert.equal(checkNpmPackage(strBin, "@openai/codex")?.binPath, join(strDir, "bin", "codex.js"));

    const escape = tempDir("npm-escape-");
    const escapeDir = fakeNpmPackage(escape, "@openai/codex", "0.177.4", { codex: "../../evil.js" }, false);
    writeFileSync(join(dirname(escapeDir), "evil.js"), "boom", "utf8");
    assert.equal(checkNpmPackage(escape, "@openai/codex"), null);

    assert.equal(checkNpmPackage(tempDir("npm-missing-"), "@openai/codex"), null);
  });
});

describe("inspectSlotFor / listSlots", () => {
  it("假包 ready 且版本取包内；托管内无包 unusable；非托管无包 unknown", () => {
    const dataDir = tempDir("inspect-for-");
    const root = join(dataDir, "harness", "mcode", "slots", "mcode-0.8.8");
    fakeNpmPackage(root, "@minimax-ai/code", "0.8.8", { mcode: "./cli.js" });
    const rec = slotRecord({ id: "mcode-0.8.8", root, home: slotHome(dataDir, "mcode", "mcode-0.8.8"), version: "0.0.1" });
    const ready = inspectSlotFor(dataDir, "mcode", rec, "@minimax-ai/code");
    assert.equal(ready.status, "ready");
    assert.equal(ready.harness_id, "mcode");
    assert.equal(ready.version, "0.8.8");
    assert.equal(ready.home, rec.home);
    assert.equal(typeof ready.size_bytes, "number");

    const managed = join(dataDir, "harness", "mcode", "slots", "gone");
    mkdirSync(managed, { recursive: true });
    const unusable = inspectSlotFor(dataDir, "mcode", slotRecord({ root: managed, version: "1.2.3" }), "@minimax-ai/code");
    assert.equal(unusable.status, "unusable");
    assert.equal(unusable.version, "1.2.3");

    const outside = inspectSlotFor(dataDir, "mcode", slotRecord({ root: join(dataDir, "not-here"), version: "" }), "@minimax-ai/code");
    assert.equal(outside.status, "unknown");
    assert.equal(outside.version, null);
    assert.equal(outside.size_bytes, null);

    writeSlots(dataDir, "mcode", [rec]);
    const listed = listSlots(dataDir, "mcode", "@minimax-ai/code");
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.status, "ready");
  });
});
