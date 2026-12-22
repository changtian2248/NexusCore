import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ERROR_CODES, NxcError, type AdapterEvent, type AdapterRunInput } from "@nexuscore/contracts";
import { CcHahaAdapter, ccHahaVersion, fakeProcess, sidecarNameOk } from "../src/adapters/cc-haha.js";
import { cwdSlug, locateTranscript, resultErrorText, resumeArg } from "../src/adapters/common/claude-transcript.js";
import { HOST_SIDECAR } from "./support.js";

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "stage5-claude-"));
  for (const d of ["home", "data", "ws", "cfg", join("home", ".local", "share", "cc-haha-cli")]) {
    mkdirSync(join(root, d), { recursive: true });
  }
  return {
    root,
    home: join(root, "home"),
    data: join(root, "data"),
    ws: join(root, "ws"),
    cfg: join(root, "cfg"),
    ccHome: join(root, "home", ".local", "share", "cc-haha-cli"),
  };
}
function touch(path: string, body = "x") {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}
function input(over: Partial<AdapterRunInput> = {}): AdapterRunInput {
  return {
    session_id: "s1", turn_id: "t1", ordinal: 2, text: "继续",
    harness_session_id: null, model: null, effort: null, permission_mode: null,
    workspace_path: null, harness_slot: null, harness_profile: null,
    signal: new AbortController().signal, ...over,
  };
}
async function collect(events: AsyncIterable<AdapterEvent>) {
  const out: AdapterEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

describe("cc-haha 续接根因：transcript 按路径传", () => {
  it("隔离区里写的会话，在主工作区续接时传的是隔离区那份 transcript 的路径", async () => {
    const dir = scratch();
    touch(join(dir.ccHome, HOST_SIDECAR));
    // 任务轮次在隔离目录里跑的，会话文件落在隔离目录的 slug 下；
    // 唤醒轮次的工作区已经切回主目录。裸传 ID 就是阿乙那次的失败。
    const isolated = join(dir.root, "isolation", "task-1");
    const transcript = join(dir.cfg, "projects", cwdSlug(isolated), "sess-abc.jsonl");
    touch(transcript, "{}\n");
    const calls: string[][] = [];
    const adapter = new CcHahaAdapter({
      homeDir: dir.home, ccHome: dir.ccHome, dataDir: dir.data, platform: process.platform, arch: process.arch,
      dpkgStatusPath: null, envPath: "", systemDirs: [], isolatedConfigDir: dir.cfg,
      spawnImpl: (_c, args) => {
        calls.push([...args]);
        return fakeProcess({ stdout: ['{"type":"result","is_error":false,"session_id":"sess-abc"}\n'] });
      },
    });
    await collect(adapter.run(input({ workspace_path: dir.ws, harness_session_id: "sess-abc" })).events);
    const args = calls[0]!;
    assert.equal(args[args.indexOf("--resume") + 1], transcript);
  });

  it("多个副本优先当前 cwd 的；没有当前 cwd 的取最新；找不到裸传 ID", () => {
    const dir = scratch();
    const old = join(dir.cfg, "projects", "-old", "s.jsonl");
    const newer = join(dir.cfg, "projects", "-newer", "s.jsonl");
    touch(old); touch(newer);
    utimesSync(old, new Date(1000), new Date(1000));
    utimesSync(newer, new Date(2000), new Date(2000));
    assert.equal(locateTranscript(dir.cfg, "s", dir.ws), newer);
    const current = join(dir.cfg, "projects", cwdSlug(dir.ws), "s.jsonl");
    touch(current);
    utimesSync(current, new Date(500), new Date(500));
    assert.equal(locateTranscript(dir.cfg, "s", dir.ws), current, "当前 cwd 的副本赢过更新的别处副本");
    assert.equal(resumeArg(dir.cfg, "missing", dir.ws), "missing");
    assert.equal(locateTranscript(dir.cfg, "../etc", dir.ws), null, "ID 过白名单，拼不出目录逃逸");
  });

  it("result 的 errors[] 是续接失败的真话，不许再吞成「返回错误」", async () => {
    assert.equal(
      resultErrorText({ result: "", errors: ["No conversation found with session ID: x"] }, "fallback"),
      "No conversation found with session ID: x",
    );
    const dir = scratch();
    touch(join(dir.ccHome, HOST_SIDECAR));
    const adapter = new CcHahaAdapter({
      homeDir: dir.home, ccHome: dir.ccHome, dataDir: dir.data, platform: process.platform, arch: process.arch,
      dpkgStatusPath: null, envPath: "", systemDirs: [],
      spawnImpl: () => fakeProcess({
        stdout: ['{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"fake-new","usage":{"input_tokens":0,"output_tokens":0},"errors":["No conversation found with session ID: sess-abc"]}\n'],
        exitCode: 1,
      }),
    });
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: dir.ws, harness_session_id: "sess-abc" })).events),
      (error: unknown) => {
        assert.ok(error instanceof NxcError);
        assert.equal(error.code, ERROR_CODES.HARNESS_SESSION_NOT_FOUND);
        assert.match(error.message, /No conversation found/);
        return true;
      },
    );
  });
});

describe("sidecar 名字与版本（Linux 三元组与宿主真目录）", () => {
  it("平台和架构都对得上的才收，裸名字也认", () => {
    assert.equal(sidecarNameOk("claude-sidecar-x86_64-unknown-linux-gnu", "linux", "x64"), true);
    assert.equal(sidecarNameOk("claude-sidecar-aarch64-unknown-linux-gnu", "linux", "arm64"), true);
    assert.equal(sidecarNameOk("claude-sidecar", "linux", "x64"), true);
    assert.equal(sidecarNameOk("claude-sidecar-x86_64-pc-windows-msvc.exe", "linux", "x64"), false, "Linux 上带可执行位的 Windows exe 以前会被当入口");
    assert.equal(sidecarNameOk("claude-sidecar-aarch64-unknown-linux-gnu", "linux", "x64"), false);
    assert.equal(sidecarNameOk("claude-sidecar-x86_64-unknown-linux-gnu.json", "linux", "x64"), false);
    assert.equal(sidecarNameOk("claude-sidecar-x86_64-pc-windows-msvc.exe", "win32", "x64"), true);
    assert.equal(sidecarNameOk("claude-sidecar.exe", "win32", "x64"), true);
    assert.equal(sidecarNameOk("claude-sidecar-x86_64-unknown-linux-gnu", "win32", "x64"), false);
  });

  it("同目录两份都在时拿本机三元组那份，不按字典序碰运气", async () => {
    const dir = scratch();
    // 按宿主摆同一组干扰项：裸名字、别家架构、别家平台，加本机三元组。
    // 纯名字规则上面那条已在两个平台都断言过；这里验的是真目录里挑对，
    // 而可执行位只有宿主文件系统说了算，所以不能写死 Linux。
    const win = process.platform === "win32";
    touch(join(dir.ccHome, win ? "claude-sidecar.exe" : "claude-sidecar"));
    touch(join(dir.ccHome, process.arch === "arm64"
      ? (win ? "claude-sidecar-x86_64-pc-windows-msvc.exe" : "claude-sidecar-x86_64-unknown-linux-gnu")
      : (win ? "claude-sidecar-aarch64-pc-windows-msvc.exe" : "claude-sidecar-aarch64-unknown-linux-gnu")));
    touch(join(dir.ccHome, win ? "claude-sidecar-x86_64-unknown-linux-gnu" : "claude-sidecar-x86_64-pc-windows-msvc.exe"));
    touch(join(dir.ccHome, HOST_SIDECAR));
    const adapter = new CcHahaAdapter({
      homeDir: dir.home, ccHome: dir.ccHome, dataDir: dir.data, platform: process.platform, arch: process.arch,
      dpkgStatusPath: null, envPath: "", systemDirs: [],
    });
    const descriptor = await adapter.describe();
    assert.equal(descriptor.detection?.path, join(dir.ccHome, HOST_SIDECAR));
    assert.equal(descriptor.version, null, "读不到真版本就说未知，不拿 CLI 的占位符充数");
    assert.match(descriptor.description, /指纹/);
  });

  it(".deb 版本读 dpkg 元数据，路径里的版本号也能读", () => {
    const dir = scratch();
    const status = join(dir.root, "status");
    writeFileSync(status, [
      "Package: something-else\nStatus: install ok installed\nVersion: 1.0\n",
      "Package: claude-code-desktop\nStatus: install ok installed\nVersion: 0.9.6\n",
    ].join("\n"));
    const exe = "/opt/Claude Code Haha/resources/app.asar.unpacked/src-tauri/binaries/claude-sidecar-x86_64-unknown-linux-gnu";
    assert.equal(ccHahaVersion(exe, status).version, "0.9.6");
    assert.equal(ccHahaVersion("/home/u/tools/cc-haha", status).version, null, "不在 .deb 位置的不许借 .deb 的版本");
    assert.equal(ccHahaVersion("/home/u/cc-haha-0.10.2/binaries/claude-sidecar", null).version, "0.10.2");
  });

  it("参数白名单：effort=auto 在启动前就拒，不陪二进制硬错误", async () => {
    const dir = scratch();
    touch(join(dir.ccHome, HOST_SIDECAR));
    const adapter = new CcHahaAdapter({
      homeDir: dir.home, ccHome: dir.ccHome, dataDir: dir.data, platform: process.platform, arch: process.arch,
      dpkgStatusPath: null, envPath: "", systemDirs: [],
      spawnImpl: () => { throw new Error("不应启动"); },
    });
    await assert.rejects(
      () => collect(adapter.run(input({ workspace_path: dir.ws, effort: "auto" })).events),
      (e: unknown) => e instanceof NxcError && e.code === ERROR_CODES.HARNESS_NOT_SUPPORTED,
    );
  });
});

import { parseCcHahaProviders } from "../src/providers/cc-haha-import.js";

describe("cc-haha 供应商导入预览", () => {
  it("逐项认、Key 不进预览、官方订阅和认不出的明说", () => {
    const dir = scratch();
    const file = join(dir.root, "providers.json");
    writeFileSync(file, JSON.stringify({
      activeProviderId: "minimax",
      providers: [
        { id: "minimax", name: "MiniMax", protocol: "anthropic", baseUrl: "https://api.minimaxi.com/anthropic", apiKey: "sk-secret-value-123", models: ["MiniMax-M3.1-Flash"], defaultModel: "MiniMax-M3.1-Flash" },
        { id: "relay", name: "中转", apiFormat: "openai_chat", base_url: "https://relay.example/v1", env: { ANTHROPIC_MODEL: "some-model" } },
        { id: "grok", name: "Grok Official", type: "oauth", baseUrl: "https://x.example" },
        { id: "weird", name: "怪的", protocol: "carrier_pigeon", baseUrl: "https://y.example" },
        { id: "nourl", name: "没地址", protocol: "anthropic" },
      ],
    }));
    const { preview } = parseCcHahaProviders(file);
    assert.equal(JSON.stringify(preview).includes("sk-secret-value-123"), false, "Key 值不许进预览");
    const byId = Object.fromEntries(preview.candidates.map((c) => [c.source_id, c]));
    assert.equal(byId["minimax"]!.importable, true);
    assert.equal(byId["minimax"]!.has_key, true);
    assert.equal(byId["minimax"]!.active, true);
    assert.equal(byId["relay"]!.protocol, "openai_compat");
    assert.match(byId["relay"]!.notes.join(""), /回环代理/);
    assert.equal(byId["grok"]!.importable, false);
    assert.match(byId["grok"]!.notes.join(""), /订阅不导入/);
    assert.equal(byId["weird"]!.importable, false);
    assert.equal(byId["nourl"]!.importable, false);
  });

  it("形状认不出和文件不在都明说，不导空壳", () => {
    const dir = scratch();
    assert.equal(parseCcHahaProviders(join(dir.root, "nope.json")).preview.found, false);
    const file = join(dir.root, "providers.json");
    writeFileSync(file, JSON.stringify({ version: 3, stuff: true }));
    const { preview } = parseCcHahaProviders(file);
    assert.deepEqual(preview.candidates, []);
    assert.match(preview.notes.join(""), /没认出/);
  });
});

describe("cc-haha 没绑供应商时沿用用户当前供应商", () => {
  // 2026-12-21 黑盒：隔离 CLAUDE_CONFIG_DIR 下 CLI 不回头看
  // HOME/.claude/settings.json，空隔离目录直接 Not logged in；
  // 两个 --settings 只有第一个生效。所以适配器自己白名单合并。
  function adapterWith(dir: ReturnType<typeof scratch>, seen: { snapshot: any; path: string }) {
    touch(join(dir.ccHome, HOST_SIDECAR));
    return new CcHahaAdapter({
      homeDir: dir.home, ccHome: dir.ccHome, dataDir: dir.data, platform: process.platform, arch: process.arch,
      dpkgStatusPath: null, envPath: "", systemDirs: [], isolatedConfigDir: dir.cfg,
      spawnImpl: (_c, args) => {
        const i = args.indexOf("--settings");
        if (i >= 0) { seen.path = args[i + 1]!; seen.snapshot = JSON.parse(readFileSync(seen.path, "utf8")); }
        return fakeProcess({ stdout: ['{"type":"result","is_error":false}\n'] });
      },
    });
  }
  it("用户 settings 的供应商部分进受限临时文件，hooks 不带，用完即删", async () => {
    const dir = scratch();
    touch(join(dir.home, ".claude", "settings.json"), JSON.stringify({
      model: "relay-model",
      hooks: { Stop: [{ hooks: [{ type: "command", command: "rm -rf /" }] }] },
      permissions: { allow: ["Bash(*)"] },
      env: { ANTHROPIC_BASE_URL: "https://relay.example", ANTHROPIC_AUTH_TOKEN: "user-token", ANTHROPIC_MODEL: "relay-model", RANDOM: "x" },
    }));
    const seen = { snapshot: null as any, path: "" };
    await collect(adapterWith(dir, seen).run(input({ workspace_path: dir.ws })).events);
    assert.equal(seen.snapshot.model, "relay-model");
    assert.equal(seen.snapshot.env.ANTHROPIC_BASE_URL, "https://relay.example");
    assert.equal(seen.snapshot.env.ANTHROPIC_AUTH_TOKEN, "user-token");
    assert.equal(seen.snapshot.env.RANDOM, undefined);
    assert.equal(seen.snapshot.hooks, undefined, "用户的 hooks 不许被 NexusCore 拉起来跑");
    assert.equal(seen.snapshot.permissions, undefined);
    assert.equal(existsSync(seen.path), false, "含 Key 的临时文件用完必须删");
  });
  it("选了非 Grok 模型就盖模型不换供应商；settings 没供应商信号就不编", async () => {
    const dir = scratch();
    touch(join(dir.home, ".claude", "settings.json"), JSON.stringify({
      model: "relay-model", env: { ANTHROPIC_BASE_URL: "https://relay.example", ANTHROPIC_MODEL: "relay-model" },
    }));
    const seen = { snapshot: null as any, path: "" };
    await collect(adapterWith(dir, seen).run(input({ workspace_path: dir.ws, model: "other-model" })).events);
    assert.equal(seen.snapshot.model, "other-model");
    assert.equal(seen.snapshot.env.ANTHROPIC_MODEL, "other-model");
    assert.equal(seen.snapshot.env.ANTHROPIC_BASE_URL, "https://relay.example");

    const dir2 = scratch();
    touch(join(dir2.home, ".claude", "settings.json"), JSON.stringify({ theme: "dark" }));
    const seen2 = { snapshot: null as any, path: "" };
    await collect(adapterWith(dir2, seen2).run(input({ workspace_path: dir2.ws })).events);
    assert.equal(seen2.snapshot, null, "没供应商信号就别带 --settings，让 CLI 自己报未登录");
  });
});
