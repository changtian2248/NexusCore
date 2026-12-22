import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ERROR_CODES, NxcError, type AdapterRunInput } from "@nexuscore/contracts";
import { DshAdapter, fakeProcess } from "../src/adapters/dsh.js";
import { detectDshCapabilities } from "../src/adapters/dsh-capabilities.js";

function scratch(): { root: string; data: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), "dsh-cap-"));
  const data = join(root, "data");
  const home = join(root, "dsh-home");
  mkdirSync(data, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { root, data, home };
}

/** 最小假槽位：dsh 包 + headless 包，旗和 usage 风格按兼容组给。 */
function plantSlot(
  parent: string,
  version: string,
  group: "k0" | "k1" | "k2",
  usage: "camel" | "snake" = "camel",
): string {
  const root = join(parent, `slot-${version}`);
  const pkgDir = join(root, "node_modules", "@deepseek-ai", "dsh");
  mkdirSync(join(pkgDir, "lib"), { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: "@deepseek-ai/dsh", version, bin: { dsh: "lib/bin.js" } }),
  );
  writeFileSync(join(pkgDir, "lib", "bin.js"), "// launcher\n");

  const headless = join(root, "node_modules", "@deepseek-ai", "dsh-headless");
  mkdirSync(join(headless, "lib"), { recursive: true });
  writeFileSync(join(headless, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-headless", version }));
  writeFileSync(join(headless, "lib", "index.js"), "export {}\n");
  const options = ['.option("--profile <name>"'];
  if (group !== "k0") options.push('.option("--json"', '.option("--session-id <id>"');
  if (group === "k2") {
    options.push('.option("--permission-mode <preset>"', '.option("--approval-policy <p>"', '.option("--add-dir <path>"');
  }
  writeFileSync(join(headless, "lib", "startup.js"), `${options.join("\n")}\n`);
  const keys =
    usage === "snake"
      ? "input_tokens output_tokens total_tokens"
      : "inputTokens outputTokens totalTokens";
  writeFileSync(
    join(headless, "lib", "json-stream-x.js"),
    `type: "session"\ntype: "status"\ntype: "text"\ntype: "final"\ntype: "error"\n${keys}\n`,
  );
  return root;
}

function writeSlots(data: string, slots: { id: string; root: string; dsh_home: string }[]): void {
  const dir = join(data, "harness", "dsh");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "slots.json"), JSON.stringify({ slots }));
}

function input(over: Partial<AdapterRunInput> = {}): AdapterRunInput {
  return {
    session_id: "sess-1",
    turn_id: "turn-1",
    ordinal: 1,
    text: "你好",
    harness_session_id: null,
    model: null,
    effort: null,
    permission_mode: null,
    workspace_path: null,
    harness_slot: null,
    harness_profile: null,
    signal: new AbortController().signal,
    ...over,
  };
}

// A5：A2 探针证实预设只有三个，plan-mode 是旧广告编出来的。
const PERMISSIONS = ["read-only", "workspace-write", "danger-full-access"];

describe("detectDshCapabilities", () => {
  it("reads a K1 slot as json without permission flags", () => {
    const dir = scratch();
    const root = plantSlot(dir.root, "0.1.7-rc.2", "k1");
    const caps = detectDshCapabilities(root);
    assert.equal(caps.detected, true);
    assert.equal(caps.headlessEntryFound, true);
    assert.equal(caps.flags.json, true);
    assert.equal(caps.flags.sessionId, true);
    assert.equal(caps.flags.permissionMode, false);
    assert.equal(caps.flags.approvalPolicy, false);
    assert.equal(caps.flags.addDir, false);
    assert.equal(caps.usageStyle, "camel");
    assert.ok(caps.events.includes("error"));
    assert.ok(caps.events.includes("session"));
    assert.ok(caps.events.includes("final"));
  });

  it("reads a K2 slot with all three permission flags", () => {
    const dir = scratch();
    const root = plantSlot(dir.root, "0.3.0-rc.3", "k2");
    const caps = detectDshCapabilities(root);
    assert.equal(caps.flags.permissionMode, true);
    assert.equal(caps.flags.approvalPolicy, true);
    assert.equal(caps.flags.addDir, true);
  });

  it("does not mistake --session for --session-id", () => {
    const dir = scratch();
    const root = plantSlot(dir.root, "0.1.7-rc.2", "k0");
    const headless = join(root, "node_modules", "@deepseek-ai", "dsh-headless");
    writeFileSync(join(headless, "lib", "startup.js"), '.option("--json"\n.option("--session <id>"\n');
    const caps = detectDshCapabilities(root);
    assert.equal(caps.flags.json, true);
    assert.equal(caps.flags.sessionId, false);
  });

  it("returns detected:false when the headless package is missing", () => {
    const dir = scratch();
    const caps = detectDshCapabilities(join(dir.root, "nope"));
    assert.equal(caps.detected, false);
    assert.equal(caps.headlessDir, null);
    assert.equal(caps.usageStyle, "unknown");
  });

  it("finds the headless package when root is the dsh package itself", () => {
    const dir = scratch();
    const root = plantSlot(dir.root, "0.3.0-rc.3", "k2", "snake");
    const pkgDir = join(root, "node_modules", "@deepseek-ai", "dsh");
    const caps = detectDshCapabilities(pkgDir);
    assert.equal(caps.detected, true);
    assert.equal(caps.usageStyle, "snake");
  });
});

describe("dsh feature gating", () => {
  it("advertises permission modes only for a slot whose package has the flag", async () => {
    const dir = scratch();
    const k1 = plantSlot(dir.root, "0.1.7-rc.2", "k1");
    const k2 = plantSlot(dir.root, "0.3.0-rc.3", "k2");
    writeSlots(dir.data, [{ id: "new", root: k2, dsh_home: dir.home }]);
    const enabled = await new DshAdapter({ dataDir: dir.data }).describe();
    assert.deepEqual(enabled.capabilities.permission_modes, PERMISSIONS);

    writeSlots(dir.data, [{ id: "old", root: k1, dsh_home: dir.home }]);
    const disabled = await new DshAdapter({ dataDir: dir.data }).describe();
    assert.deepEqual(disabled.capabilities.permission_modes, []);
  });

  it("skips a slot without --json and still describes the rest", async () => {
    const dir = scratch();
    const dead = plantSlot(dir.root, "0.0.1-rc.5", "k0");
    const live = plantSlot(dir.root, "0.1.7-rc.2", "k1");
    writeSlots(dir.data, [
      { id: "ancient", root: dead, dsh_home: dir.home },
      { id: "kept", root: live, dsh_home: dir.home },
    ]);
    const descriptor = await new DshAdapter({ dataDir: dir.data }).describe();
    assert.equal(descriptor.availability, "not_configured");
    assert.equal(descriptor.version, "0.1.7-rc.2");
    assert.match(descriptor.description, /1 个：kept@0\.1\.7-rc\.2/);
    assert.match(descriptor.description, /已跳过槽位 ancient@0\.0\.1-rc\.5/);
  });

  it("reports not_configured when every slot lacks --json", async () => {
    const dir = scratch();
    const dead = plantSlot(dir.root, "0.0.1-rc.1", "k0");
    writeSlots(dir.data, [{ id: "ancient", root: dead, dsh_home: dir.home }]);
    const descriptor = await new DshAdapter({ dataDir: dir.data }).describe();
    assert.equal(descriptor.installed, false);
    assert.equal(descriptor.availability, "not_configured");
    assert.match(descriptor.unavailable_reason ?? "", /不支持 --json/);
  });

  it("trusts the package over the version number for an unknown future release", async () => {
    const dir = scratch();
    const root = plantSlot(dir.root, "9.9.9-rc.1", "k2");
    writeSlots(dir.data, [{ id: "future", root, dsh_home: dir.home }]);
    const descriptor = await new DshAdapter({ dataDir: dir.data }).describe();
    assert.deepEqual(descriptor.capabilities.permission_modes, PERMISSIONS);
    assert.match(descriptor.description, /9\.9\.9-rc\.1 未列入兼容矩阵（已按包内特征自动识别）/);

    let spawned = 0;
    const adapter = new DshAdapter({
      dataDir: dir.data,
      spawnImpl: () => {
        spawned += 1;
        return fakeProcess({ stdout: ['{"type":"final","sessionId":"s","reason":"stop","text":""}\n'] });
      },
    });
    const calls: string[][] = [];
    const watching = new DshAdapter({
      dataDir: dir.data,
      spawnImpl: (_command, args) => {
        calls.push([...args]);
        return fakeProcess({ stdout: ['{"type":"final","sessionId":"s","reason":"stop","text":""}\n'] });
      },
    });
    await collect(watching.run(input({ permission_mode: "read-only" })).events);
    assert.equal(spawned, 0);
    assert.ok(calls[0]?.includes("--permission-mode"));
    assert.equal(calls[0]?.at(-1), "-");
  });

  it("refuses permission mode when a 0.3.0 package is missing the flag", async () => {
    const dir = scratch();
    const root = plantSlot(dir.root, "0.3.0-rc.3", "k1");
    writeSlots(dir.data, [{ id: "liar", root, dsh_home: dir.home }]);
    const descriptor = await new DshAdapter({ dataDir: dir.data }).describe();
    assert.deepEqual(descriptor.capabilities.permission_modes, []);

    let spawned = 0;
    const adapter = new DshAdapter({
      dataDir: dir.data,
      spawnImpl: () => {
        spawned += 1;
        throw new Error("不该启动");
      },
    });
    await assert.rejects(
      () => collect(adapter.run(input({ permission_mode: "read-only" })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_NOT_SUPPORTED);
        assert.match(error.message, /0\.3\.0-rc\.3/);
        assert.match(error.message, /包内没有 --permission-mode/);
        return true;
      },
    );
    assert.equal(spawned, 0);
  });

  it("refuses a slot without --json before spawning", async () => {
    const dir = scratch();
    const root = plantSlot(dir.root, "0.0.1-rc.5", "k0");
    writeSlots(dir.data, [{ id: "ancient", root, dsh_home: dir.home }]);
    let spawned = 0;
    const adapter = new DshAdapter({
      dataDir: dir.data,
      spawnImpl: () => {
        spawned += 1;
        throw new Error("不该启动");
      },
    });
    await assert.rejects(
      () => collect(adapter.run(input()).events),
      (error: unknown) => error instanceof NxcError && error.code === ERROR_CODES.HARNESS_NOT_SUPPORTED,
    );
    assert.equal(spawned, 0);
  });

  it("refuses a resume when the package has no --session-id", async () => {
    const dir = scratch();
    const root = plantSlot(dir.root, "0.1.7-rc.2", "k1");
    const headless = join(root, "node_modules", "@deepseek-ai", "dsh-headless");
    writeFileSync(join(headless, "lib", "startup.js"), '.option("--json"\n');
    writeSlots(dir.data, [{ id: "nosession", root, dsh_home: dir.home }]);
    let spawned = 0;
    const adapter = new DshAdapter({
      dataDir: dir.data,
      spawnImpl: () => {
        spawned += 1;
        throw new Error("不该启动");
      },
    });
    await assert.rejects(
      () => collect(adapter.run(input({ harness_session_id: "session-9" })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_NOT_SUPPORTED);
        assert.match(error.message, /--session-id/);
        return true;
      },
    );
    assert.equal(spawned, 0);
  });

  it("falls back to the version number when the headless package is missing", async () => {
    const dir = scratch();
    const root = join(dir.root, "bare");
    const pkgDir = join(root, "node_modules", "@deepseek-ai", "dsh");
    mkdirSync(join(pkgDir, "lib"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.1.7-rc.2", bin: { dsh: "lib/bin.js" } }),
    );
    writeFileSync(join(pkgDir, "lib", "bin.js"), "");
    writeSlots(dir.data, [{ id: "bare", root, dsh_home: dir.home }]);

    const descriptor = await new DshAdapter({ dataDir: dir.data }).describe();
    assert.deepEqual(descriptor.capabilities.permission_modes, []);
    assert.match(descriptor.description, /未能读取 headless 包特征，按版本号保守推断/);

    let spawned = 0;
    const adapter = new DshAdapter({
      dataDir: dir.data,
      spawnImpl: () => {
        spawned += 1;
        throw new Error("不该启动");
      },
    });
    await assert.rejects(
      () => collect(adapter.run(input({ permission_mode: "read-only" })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.match(error.message, /按版本号保守推断/);
        return true;
      },
    );
    assert.equal(spawned, 0);
  });

  it("still allows permission mode on a 0.2.2 slot whose headless package is missing", async () => {
    const dir = scratch();
    const root = join(dir.root, "bare");
    const pkgDir = join(root, "node_modules", "@deepseek-ai", "dsh");
    mkdirSync(join(pkgDir, "lib"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.2-rc.5", bin: { dsh: "lib/bin.js" } }),
    );
    writeFileSync(join(pkgDir, "lib", "bin.js"), "");
    writeSlots(dir.data, [{ id: "bare", root, dsh_home: dir.home }]);
    const descriptor = await new DshAdapter({ dataDir: dir.data }).describe();
    assert.deepEqual(descriptor.capabilities.permission_modes, PERMISSIONS);
  });
});

async function collect(events: AsyncIterable<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const event of events) out.push(event);
  return out;
}
