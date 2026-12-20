import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { runtimeInfoSchema, runtimeServerFileSchema } from "@nexuscore/contracts";

/** 编译后的入口：dist-test/src/main.js（由 fileURLToPath 相对本文件解析）。 */
const mainJs = fileURLToPath(new URL("../src/main.js", import.meta.url));

const TOKEN = "standalone-token";

/** 子进程：stdin 忽略，stdout/stderr 都是管道。 */
type StandaloneChild = ChildProcessByStdio<null, Readable, Readable>;

interface ApiResult {
  status: number;
  json: unknown;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 只杀自己 spawn 出来的子进程：win32 用 taskkill /PID <pid>，其它平台 SIGKILL。 */
function killOwnChild(child: StandaloneChild): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
    return;
  }
  child.kill("SIGKILL");
}

/** 等待子进程退出；超时后按自己的 pid 强杀。 */
async function waitExit(child: StandaloneChild, timeoutMs = 15000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  const timer = sleep(timeoutMs).then(() => "timeout" as const);
  const result = await Promise.race([exited.then(() => "exited" as const), timer]);
  if (result === "timeout") {
    killOwnChild(child);
    await exited;
  }
}

/** 优雅停止：SIGTERM + 超时兜底强杀。 */
async function stopGracefully(child: StandaloneChild): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await waitExit(child);
}

function startChild(
  dataDir: string,
  cwd: string,
  overrides: Record<string, string | undefined> = {},
): StandaloneChild {
  const env: Record<string, string | undefined> = { ...process.env };
  // 覆盖所有会用到的键，避免继承旧的 NEXUSCORE_* 干扰。
  env["NEXUSCORE_DATA_DIR"] = dataDir;
  env["NEXUSCORE_PORT"] = "0";
  env["NEXUSCORE_AUTH_TOKEN"] = TOKEN;
  env["NEXUSCORE_HOST"] = "127.0.0.1";
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return spawn(process.execPath, [mainJs], {
    cwd,
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** 轮询 <dataDir>/runtime/server.json 出现且可解析；重启时要求 pid 为新子进程。 */
async function waitForServerFile(
  dataDir: string,
  expectedPid?: number,
  timeoutMs = 20000,
): Promise<{ host: string; port: number; token: string; token_file: string; pid: number; started_at: string; api_version: string; server_version: string }> {
  const file = join(dataDir, "runtime", "server.json");
  const deadline = Date.now() + timeoutMs;
  let lastError = "文件还没出现";
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      try {
        const parsed = runtimeServerFileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
        // C5：令牌单独放，server.json 只有指针。
        assert.ok(!readFileSync(file, "utf8").includes('"token":'), "server.json 里不该有令牌本体");
        const token = readFileSync(join(dataDir, "runtime", parsed.token_file), "utf8").trim();
        if (expectedPid === undefined || parsed.pid === expectedPid) return { ...parsed, token };
        lastError = `pid 仍是 ${parsed.pid}，等 ${expectedPid}`;
      } catch (error) {
        lastError = `解析失败：${String(error)}`;
      }
    }
    await sleep(100);
  }
  throw new Error(`等待 ${file} 超时：${lastError}`);
}

async function api(
  base: string,
  token: string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResult> {
  const headers: Record<string, string> = {};
  if (token !== null) headers["authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(`${base}${path}`, init);
  const json = (await response.json()) as unknown;
  return { status: response.status, json };
}

async function waitIdle(base: string, token: string, sessionId: string): Promise<void> {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const res = await api(base, token, "GET", `/api/v1/sessions/${sessionId}`);
    const status = (res.json as { session: { status: string } }).session.status;
    if (status !== "running") {
      assert.equal(status, "idle", "轮次结束后会话应回到 idle");
      return;
    }
    await sleep(50);
  }
  throw new Error(`会话 ${sessionId} 一直没回到 idle`);
}

describe("runtime 独立运行", () => {
  const dirs: string[] = [];
  const makeDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
  after(() => {
    for (const dir of dirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // 临时目录清理失败不影响断言结果。
      }
    }
  });

  it("独立启动 → runtime 信息 → 会话工作 → 重启后数据仍在", async () => {
    const dataDir = makeDir("nxc-standalone-data-");
    const cwd = makeDir("nxc-standalone-cwd-");

    // —— 启动 ① ——
    const first = startChild(dataDir, cwd);
    let sessionId = "";
    let eventCount = 0;
    let title = "";
    try {
      const serverFile = await waitForServerFile(dataDir, first.pid);
      assert.equal(serverFile.host, "127.0.0.1");
      assert.ok(serverFile.port > 0, "port 应为实际监听端口");
      assert.equal(serverFile.token, TOKEN);
      assert.equal(serverFile.pid, first.pid);
      assert.equal(serverFile.api_version, "1.0.0");
      assert.ok(serverFile.server_version.length > 0);
      assert.ok(serverFile.started_at.length > 0);

      const base = `http://127.0.0.1:${serverFile.port}`;
      const health = await api(base, TOKEN, "GET", "/api/v1/health");
      assert.equal(health.status, 200);

      const runtime = await api(base, TOKEN, "GET", "/api/v1/runtime");
      assert.equal(runtime.status, 200);
      const info = runtimeInfoSchema.parse(runtime.json);
      assert.equal(info.name, "nexuscore-runtime");
      assert.equal(info.pid, first.pid);
      assert.equal(info.port, serverFile.port);
      assert.equal(info.host, "127.0.0.1");
      assert.equal(info.ws_path, "/ws");
      assert.equal(info.adapter_protocol_version, 1);

      const noToken = await api(base, null, "GET", "/api/v1/runtime");
      assert.equal(noToken.status, 401);

      title = "独立运行会话";
      const created = await api(base, TOKEN, "POST", "/api/v1/sessions", {
        harness: "mock",
        title,
      });
      assert.equal(created.status, 201, `创建会话失败：${JSON.stringify(created.json)}`);
      sessionId = (created.json as { session: { id: string } }).session.id;

      const sent = await api(base, TOKEN, "POST", `/api/v1/sessions/${sessionId}/messages`, {
        text: "独立运行",
      });
      assert.equal(sent.status, 202);
      await waitIdle(base, TOKEN, sessionId);

      const events = await api(base, TOKEN, "GET", `/api/v1/events?session_id=${sessionId}`);
      const page = events.json as { events: { type: string; data: { status?: string } }[] };
      eventCount = page.events.length;
      const completed = page.events.find((event) => event.type === "turn.completed");
      assert.ok(completed, "应有 turn.completed 事件");
      assert.equal(completed.data.status, "succeeded");
    } finally {
      await stopGracefully(first);
      await waitExit(first);
    }

    // —— 启动 ②：同一 dataDir，pid 必须是新进程 ——
    const second = startChild(dataDir, cwd);
    try {
      const serverFile = await waitForServerFile(dataDir, second.pid);
      const base = `http://127.0.0.1:${serverFile.port}`;
      assert.equal(serverFile.pid, second.pid);
      assert.notEqual(second.pid, undefined);

      const health = await api(base, TOKEN, "GET", "/api/v1/health");
      assert.equal(health.status, 200);

      const runtime = await api(base, TOKEN, "GET", "/api/v1/runtime");
      const info = runtimeInfoSchema.parse(runtime.json);
      assert.equal(info.pid, second.pid);

      const sessions = await api(base, TOKEN, "GET", "/api/v1/sessions");
      const list = (sessions.json as { sessions: { id: string; title: string }[] }).sessions;
      const found = list.find((session) => session.id === sessionId);
      assert.ok(found, "重启后应仍能看到之前的会话");
      assert.equal(found.title, title);

      const events = await api(base, TOKEN, "GET", `/api/v1/events?session_id=${sessionId}`);
      const page = events.json as { events: unknown[] };
      assert.ok(page.events.length >= eventCount, "重启后历史事件不应减少");
    } finally {
      await stopGracefully(second);
      await waitExit(second);
    }
  });

  it("C1：远程已禁用，绑定非回环地址拒绝启动", async () => {
    const dataDir = makeDir("nxc-standalone-gate-");
    const cwd = makeDir("nxc-standalone-gate-cwd-");
    let output = "";
    const child = startChild(dataDir, cwd, {
      NEXUSCORE_HOST: "0.0.0.0",
      NEXUSCORE_AUTH_TOKEN: undefined,
    });
    child.stdout.on("data", (chunk: Buffer) => {
      output += String(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += String(chunk);
    });
    try {
      await waitExit(child, 10000);
      assert.notEqual(child.exitCode, 0, "进程应非 0 退出");
      assert.ok(
        output.includes("远程模式已禁用"),
        `输出应说明原因：${output}`,
      );
      assert.ok(!output.includes(TOKEN), "输出不得包含 token");
      assert.ok(!existsSync(join(dataDir, "runtime", "server.json")));
    } finally {
      await waitExit(child);
    }
  });

  it("回环地址未显式提供 token 时仍可启动（随机 token 写入独立的 owner-token）", async () => {
    const dataDir = makeDir("nxc-standalone-random-");
    const cwd = makeDir("nxc-standalone-random-cwd-");
    const child = startChild(dataDir, cwd, { NEXUSCORE_AUTH_TOKEN: undefined });
    try {
      const serverFile = await waitForServerFile(dataDir, child.pid);
      assert.ok(serverFile.token.length > 0);
      assert.notEqual(serverFile.token, TOKEN);
      assert.equal(serverFile.host, "127.0.0.1");
      const base = `http://127.0.0.1:${serverFile.port}`;
      const runtime = await api(base, serverFile.token, "GET", "/api/v1/runtime");
      assert.equal(runtime.status, 200);
      runtimeInfoSchema.parse(runtime.json);
    } finally {
      await stopGracefully(child);
      await waitExit(child);
    }
  });
});
