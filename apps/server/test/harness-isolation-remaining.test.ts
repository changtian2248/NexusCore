import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AdapterEvent, AdapterRunInput } from "@nexuscore/contracts";
import { ClaudeCodeAdapter, fakeProcess as fakeClaudeProcess } from "../src/adapters/claude-code.js";
import { McodeAdapter, fakeProcess as fakeMcodeProcess, type SpawnImpl } from "../src/adapters/mcode.js";
import { defaultAdapters } from "../src/adapters/index.js";

/** 全程只用临时目录与假 spawn：绝不启动真实 harness，也不碰用户真实 home。 */
function scratch(): { root: string; home: string; data: string; bin: string; work: string } {
  const root = mkdtempSync(join(tmpdir(), "harness-isolation-"));
  const home = join(root, "home");
  const data = join(root, "data");
  const bin = join(root, "bin");
  const work = join(root, "work");
  for (const dir of [home, data, bin, work]) mkdirSync(dir, { recursive: true });
  return { root, home, data, bin, work };
}

function touch(path: string, body = "x"): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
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

async function collect(events: AsyncIterable<AdapterEvent>): Promise<AdapterEvent[]> {
  const out: AdapterEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

interface Call {
  command: string;
  args: readonly string[];
  cwd: unknown;
  env: NodeJS.ProcessEnv | undefined;
}

function recordingSpawn(script: { stdout: string[] }): { spawn: SpawnImpl; calls: Call[] } {
  const calls: Call[] = [];
  const spawn: SpawnImpl = (command, args, options) => {
    calls.push({ command, args: [...args], cwd: options.cwd, env: options.env as NodeJS.ProcessEnv | undefined });
    return fakeClaudeProcess({ stdout: script.stdout, exitCode: 0 }) as never;
  };
  return { spawn, calls };
}

/** mcode 用的假 spawn（mcode 自己的 fakeProcess 带 stdin）。 */
function recordingMcodeSpawn(script: { stdout: string[] }): { spawn: SpawnImpl; calls: Call[] } {
  const calls: Call[] = [];
  const spawn: SpawnImpl = (command, args, options) => {
    calls.push({ command, args: [...args], cwd: options.cwd, env: options.env as NodeJS.ProcessEnv | undefined });
    return fakeMcodeProcess({ stdout: script.stdout, exitCode: 0 });
  };
  return { spawn, calls };
}

/** 在临时目录里放一个假的 @minimax-ai/code 包，返回 root。 */
function plantPackage(parent: string): string {
  const root = join(parent, "install");
  const pkgDir = join(root, "node_modules", "@minimax-ai", "code");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: "@minimax-ai/code", version: "0.8.8", bin: { mcode: "./cli.js" } }),
  );
  writeFileSync(join(pkgDir, "cli.js"), "");
  return root;
}

function writeMcodeConfig(data: string, config: { root?: string; data_dir?: string }): void {
  const dir = join(data, "harness", "mcode");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
}

const MCODE_SUCCESS = `${JSON.stringify({ type: "exec.completed", result: { status: "succeeded" } })}\n`;

describe("claude-code 受管隔离（CT3-BE-08）", () => {
  it("隔离目录生效：spawn env 注入 CLAUDE_CONFIG_DIR 且目录已创建，args 与未隔离一致", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "claude.exe");
    touch(exe, "exe");
    const isolatedDir = join(dir.data, "harness", "claude-code", "home");

    const isolated = recordingSpawn({ stdout: ['{"type":"result","is_error":false,"result":"好"}\n'] });
    const isolatedAdapter = new ClaudeCodeAdapter({
      dataDir: dir.data,
      homeDir: dir.home,
      envPath: "",
      exePath: exe,
      spawnImpl: isolated.spawn,
      isolatedConfigDir: isolatedDir,
    });
    await collect(isolatedAdapter.run(input({ workspace_path: dir.work })).events);

    const plain = recordingSpawn({ stdout: ['{"type":"result","is_error":false,"result":"好"}\n'] });
    const plainAdapter = new ClaudeCodeAdapter({
      dataDir: dir.data,
      homeDir: dir.home,
      envPath: "",
      exePath: exe,
      spawnImpl: plain.spawn,
    });
    await collect(plainAdapter.run(input({ workspace_path: dir.work })).events);

    assert.equal(isolated.calls.length, 1);
    assert.equal(isolated.calls[0]!.env?.["CLAUDE_CONFIG_DIR"], isolatedDir);
    assert.equal(isolated.calls[0]!.env?.["PATH"], process.env["PATH"]);
    assert.equal(statSync(isolatedDir).isDirectory(), true);
    // logical 参数（除 prompt 外的全部参数）与未隔离实例一致。
    assert.deepEqual(isolated.calls[0]!.args, plain.calls[0]!.args);
    assert.equal(isolated.calls[0]!.command, plain.calls[0]!.command);
  });

  it("未传 isolatedConfigDir：env 走白名单（A4，不再是 process.env 本身），describe 仍看 ~/.claude", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "claude.exe");
    touch(exe, "exe");
    const recorded = recordingSpawn({ stdout: ['{"type":"result","is_error":false,"result":"好"}\n'] });
    const adapter = new ClaudeCodeAdapter({
      dataDir: dir.data,
      homeDir: dir.home,
      envPath: "",
      exePath: exe,
      spawnImpl: recorded.spawn,
    });
    await collect(adapter.run(input({ workspace_path: dir.work })).events);
    assert.equal(recorded.calls[0]!.env?.["CLAUDE_CONFIG_DIR"], undefined);

    touch(join(dir.home, ".claude", ".credentials.json"), "{}");
    const descriptor = await adapter.describe();
    assert.equal(descriptor.installed, true);
    assert.equal(descriptor.auth_state, "configured");
    assert.equal(descriptor.availability, "unverified");
    assert.equal(descriptor.unavailable_reason, null);
  });

  it("describe 只看隔离目录：用户 ~/.claude 凭据不再影响可用性", async () => {
    const dir = scratch();
    const exe = join(dir.bin, "claude.exe");
    touch(exe, "exe");
    const isolatedDir = join(dir.data, "harness", "claude-code", "home");
    mkdirSync(isolatedDir, { recursive: true });
    // 用户目录有凭据，但隔离目录为空。
    touch(join(dir.home, ".claude", ".credentials.json"), "{}");

    const adapter = new ClaudeCodeAdapter({
      dataDir: dir.data,
      homeDir: dir.home,
      envPath: "",
      exePath: exe,
      isolatedConfigDir: isolatedDir,
    });
    const missing = await adapter.describe();
    assert.equal(missing.installed, true);
    assert.equal(missing.auth_state, "missing");
    assert.equal(missing.availability, "not_configured");
    assert.match(missing.unavailable_reason ?? "", /CLAUDE_CONFIG_DIR=/);
    assert.ok((missing.unavailable_reason ?? "").includes(isolatedDir));
    assert.match(missing.unavailable_reason ?? "", /不会影响 ~\/\.claude/);

    // 只在隔离目录放非空凭据文件（仅 stat，不读内容）。
    touch(join(isolatedDir, ".credentials.json"), "{}");
    const ready = await adapter.describe();
    assert.equal(ready.auth_state, "configured");
    assert.equal(ready.availability, "unverified");
    assert.equal(ready.unavailable_reason, null);
  });
});

describe("mcode 受管隔离（CT3-BE-08）", () => {
  it("隔离目录生效：spawn env 注入 MINIMAX_DATA_DIR 且目录已创建；未传时不注入", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root);
    writeMcodeConfig(dir.data, { root });
    const isolatedDir = join(dir.data, "harness", "mcode", "home");

    const isolated = recordingMcodeSpawn({ stdout: [MCODE_SUCCESS] });
    const isolatedAdapter = new McodeAdapter({
      dataDir: dir.data,
      homeDir: dir.home,
      platform: "linux",
      nodePath: "node-test",
      spawnImpl: isolated.spawn,
      isolatedDataDir: isolatedDir,
    });
    await collect(isolatedAdapter.run(input({ workspace_path: dir.work })).events);
    assert.equal(isolated.calls.length, 1);
    assert.equal(isolated.calls[0]!.env?.["MINIMAX_DATA_DIR"], isolatedDir);
    assert.equal(existsSync(isolatedDir), true);

    const plain = recordingMcodeSpawn({ stdout: [MCODE_SUCCESS] });
    const plainAdapter = new McodeAdapter({
      dataDir: dir.data,
      homeDir: dir.home,
      platform: "linux",
      nodePath: "node-test",
      spawnImpl: plain.spawn,
    });
    await collect(plainAdapter.run(input({ workspace_path: dir.work })).events);
    assert.equal(plain.calls[0]!.env?.["MINIMAX_DATA_DIR"], undefined);
  });

  it("配置 data_dir 优先于 isolatedDataDir", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root);
    const configured = join(dir.root, "configured-data");
    mkdirSync(configured, { recursive: true });
    writeMcodeConfig(dir.data, { root, data_dir: configured });
    const isolatedDir = join(dir.data, "harness", "mcode", "home");

    const recorded = recordingMcodeSpawn({ stdout: [MCODE_SUCCESS] });
    const adapter = new McodeAdapter({
      dataDir: dir.data,
      homeDir: dir.home,
      platform: "linux",
      nodePath: "node-test",
      spawnImpl: recorded.spawn,
      isolatedDataDir: isolatedDir,
    });
    await collect(adapter.run(input({ workspace_path: dir.work })).events);
    assert.equal(recorded.calls[0]!.env?.["MINIMAX_DATA_DIR"], configured);
    // 显式 data_dir 时不补建隔离目录。
    assert.equal(existsSync(isolatedDir), false);
  });

  it("describe 的登录判定改用隔离目录", async () => {
    const dir = scratch();
    const root = plantPackage(dir.root);
    writeMcodeConfig(dir.data, { root });
    const isolatedDir = join(dir.data, "harness", "mcode", "home");
    mkdirSync(isolatedDir, { recursive: true });
    // 用户 ~/.minimax 有登录夹具，隔离目录为空。
    touch(join(dir.home, ".minimax", "auth.json"), JSON.stringify({ token: "sk-fixture" }));

    const adapter = new McodeAdapter({
      dataDir: dir.data,
      homeDir: dir.home,
      platform: "linux",
      isolatedDataDir: isolatedDir,
    });
    const missing = await adapter.describe();
    assert.equal(missing.installed, true);
    assert.equal(missing.auth_state, "missing");
    assert.equal(missing.availability, "not_configured");
    assert.match(missing.unavailable_reason ?? "", /MINIMAX_DATA_DIR=/);
    assert.ok((missing.unavailable_reason ?? "").includes(isolatedDir));
    assert.match(missing.unavailable_reason ?? "", /不会影响 ~\/\.minimax/);

    touch(join(isolatedDir, "auth.json"), JSON.stringify({ token: "sk-fixture" }));
    const ready = await adapter.describe();
    assert.equal(ready.auth_state, "configured");
    assert.equal(ready.availability, "unverified");
    assert.equal(ready.unavailable_reason, null);
  });
});

describe("defaultAdapters 接线（CT3-BE-08）", () => {
  it("claude-code / mcode 拿到受管隔离目录，不启动任何进程", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "harness-default-")), "data");
    const adapters = defaultAdapters(dir);
    const claude = adapters.find((adapter) => adapter.id === "claude-code") as unknown as {
      isolatedConfigDir?: string;
    };
    const mcode = adapters.find((adapter) => adapter.id === "mcode") as unknown as {
      isolatedDataDir?: string;
    };
    assert.equal(claude.isolatedConfigDir, join(dir, "harness", "claude-code", "home"));
    assert.equal(mcode.isolatedDataDir, join(dir, "harness", "mcode", "home"));
  });
});
