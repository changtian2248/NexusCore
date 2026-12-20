// NexusCore 本地同源网关测试（node --test，>= 12 条：本地模式 8 条 + 远程模式 5 条）。
// 所有临时目录都放在 <repo>/.dispatch/tmp/ 下，测试内用 fs.rmSync 清理自身临时目录；
// 假上游 / 假 runtime 均只监听 127.0.0.1 的随机端口，不写 ~/.nexuscore。

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createGateway, startGateway } from "./server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const DISPATCH_TMP = path.join(REPO_ROOT, ".dispatch", "tmp");
const REAL_RENDERER_DIST = path.join(REPO_ROOT, "apps", "desktop", "renderer", "dist");

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 在 .dispatch/tmp 下创建本测试专属临时目录，并在测试结束后清理。 */
function makeTempDir(t, prefix = "M6-BE-01-") {
  fs.mkdirSync(DISPATCH_TMP, { recursive: true });
  const dir = fs.mkdtempSync(path.join(DISPATCH_TMP, prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** 清空远程相关环境变量（避免宿主环境干扰测试，同时模拟「未设置」）。 */
function cleanRemoteEnv(extra = {}) {
  return {
    NEXUSCORE_REMOTE_URL: "",
    NEXUSCORE_REMOTE_TOKEN: "",
    NEXUSCORE_REMOTE_INSECURE: "",
    ...extra,
  };
}

/** 构造假 renderer 目录 + renderer 外部的 secret.txt + dataDir。 */
function makeRenderer(t) {
  const root = makeTempDir(t);
  const rendererDir = path.join(root, "renderer");
  fs.mkdirSync(path.join(rendererDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(root, "secret.txt"), "TOP-SECRET-OUTSIDE-RENDERER", "utf8");
  fs.writeFileSync(
    path.join(rendererDir, "host.html"),
    '<!doctype html><html><body><div id="host-root"></div><script type="module" src="/assets/app.js"></script></body></html>',
    "utf8",
  );
  fs.writeFileSync(
    path.join(rendererDir, "index.html"),
    '<!doctype html><html><body><div id="root"></div></body></html>',
    "utf8",
  );
  fs.writeFileSync(
    path.join(rendererDir, "assets", "app.js"),
    'console.log("nexuscore-fake-app");',
    "utf8",
  );
  fs.writeFileSync(path.join(rendererDir, "assets", "app.css"), "body{color:#fff}", "utf8");
  return { root, rendererDir, dataDir: path.join(root, "data") };
}

function writeServerJson(dataDir, value) {
  const dir = path.join(dataDir, "runtime");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "server.json");
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), "utf8");
  return file;
}

/** 起一个假上游 runtime：/api/echo 记录请求头并返回 JSON，/ws 升级返回 101 后回显 URL 并关闭。 */
async function startFakeUpstream(t) {
  const state = { apiRequests: [], wsRequests: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      state.apiRequests.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url && req.url.startsWith("/api/echo")) {
        const payload = JSON.stringify({
          auth: req.headers.authorization ?? null,
          host: req.headers.host ?? null,
          url: req.url,
          method: req.method,
          body,
        });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(payload);
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  server.on("upgrade", (req, socket) => {
    state.wsRequests.push({ url: req.url, headers: req.headers });
    socket.on("error", () => {});
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
    );
    socket.write(`echo:${req.url}`);
    socket.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  return { server, port, state };
}

/** 原始 HTTP 请求：路径原样发出（不经 URL 规范化），用于路径穿越用例。 */
function rawRequest({ port, method = "GET", path: reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

/** 原始 WebSocket 升级请求：返回是否升级成功、状态行、收到的字节。 */
function wsUpgradeRequest({ port, path: reqPath, headers = {}, timeoutMs = 4000 }) {
  return new Promise((resolve) => {
    let settled = false;
    let upgraded = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: reqPath,
      agent: false,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
        ...headers,
      },
    });
    const timer = setTimeout(() => {
      req.destroy();
      finish({ upgraded: false, reason: "timeout", data: "" });
    }, timeoutMs);
    req.on("upgrade", (res, socket, head) => {
      upgraded = true;
      const chunks = [];
      if (head && head.length > 0) chunks.push(head);
      socket.on("data", (chunk) => chunks.push(chunk));
      const done = () => {
        clearTimeout(timer);
        socket.destroy();
        finish({
          upgraded: true,
          status: res.statusCode,
          headers: res.headers,
          data: Buffer.concat(chunks).toString("utf8"),
        });
      };
      socket.on("end", done);
      socket.on("close", done);
      socket.on("error", done);
    });
    req.on("response", (res) => {
      clearTimeout(timer);
      res.resume();
      finish({ upgraded: false, status: res.statusCode, reason: "response", data: "" });
    });
    req.on("error", (err) => {
      clearTimeout(timer);
      if (!upgraded) finish({ upgraded: false, reason: err.code ?? err.message, data: "" });
    });
    req.on("close", () => {
      if (!upgraded) {
        clearTimeout(timer);
        finish({ upgraded: false, reason: "closed", data: "" });
      }
    });
    req.end();
  });
}

async function waitForPidExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (!alive) return true;
    await delay(100);
  }
  return false;
}

const FAKE_RUNTIME_SOURCE = `
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const dataDir = process.env.NEXUSCORE_DATA_DIR;
const runtimeDir = path.join(dataDir, "runtime");
fs.mkdirSync(runtimeDir, { recursive: true });

// 记录收到的环境变量 key 与关键值，供测试断言未注入 NEXUSCORE_AUTH_TOKEN。
fs.writeFileSync(
  path.join(dataDir, "child-env.json"),
  JSON.stringify({
    keys: Object.keys(process.env),
    dataDir,
    host: process.env.NEXUSCORE_HOST,
    port: process.env.NEXUSCORE_PORT,
    pid: process.pid,
  }),
);
if (process.env.NEXUSCORE_AUTH_TOKEN) {
  fs.writeFileSync(
    path.join(dataDir, "auth-token-leaked.txt"),
    String(process.env.NEXUSCORE_AUTH_TOKEN),
  );
}

const token = "child-runtime-token-789";
const server = http.createServer((req, res) => {
  const payload = JSON.stringify({
    auth: req.headers.authorization || null,
    url: req.url,
    pid: process.pid,
  });
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(payload);
});

server.listen(
  Number(process.env.NEXUSCORE_PORT || "0"),
  process.env.NEXUSCORE_HOST || "127.0.0.1",
  () => {
    const port = server.address().port;
    const target = path.join(runtimeDir, "server.json");
    const tmp = target + ".tmp";
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        host: process.env.NEXUSCORE_HOST,
        port,
        token,
        pid: process.pid,
        started_at: new Date().toISOString(),
      }),
    );
    fs.renameSync(tmp, target);
  },
);

process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
});
`;

test("1. 启动写出 runtime/gateway.json，静态路由 / 跳转 / 资源缓存头正确", async (t) => {
  const { rendererDir, dataDir } = makeRenderer(t);
  const logs = [];
  const gw = await startGateway({ dataDir, rendererDir, log: (line) => logs.push(line) });
  t.after(() => gw.close());

  assert.ok(Number.isInteger(gw.port) && gw.port > 0);
  assert.equal(gw.url, `http://127.0.0.1:${gw.port}`);

  const gatewayFile = path.join(dataDir, "runtime", "gateway.json");
  const info = JSON.parse(fs.readFileSync(gatewayFile, "utf8"));
  assert.equal(info.host, "127.0.0.1");
  assert.equal(info.port, gw.port);
  assert.equal(info.url, gw.url);
  assert.equal(info.pid, process.pid);
  assert.equal(info.runtime_pid, null);
  assert.ok(!Number.isNaN(Date.parse(info.started_at)));

  const host = await fetch(`${gw.url}/host.html`);
  assert.equal(host.status, 200);
  assert.equal(host.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(host.headers.get("cache-control"), "no-store");
  assert.equal(host.headers.get("x-content-type-options"), "nosniff");
  assert.equal(host.headers.get("referrer-policy"), "no-referrer");
  assert.match(await host.text(), /<div id="host-root">/);

  const index = await fetch(`${gw.url}/index.html`);
  assert.equal(index.status, 200);
  assert.equal(index.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(await index.text(), /<div id="root">/);

  const root = await fetch(`${gw.url}/`, { redirect: "manual" });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "/host.html");
  assert.equal(root.headers.get("cache-control"), "no-store");

  const asset = await fetch(`${gw.url}/assets/app.js`);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(asset.headers.get("x-content-type-options"), "nosniff");
  assert.equal(asset.headers.get("referrer-policy"), "no-referrer");
  assert.equal(await asset.text(), 'console.log("nexuscore-fake-app");');

  const css = await fetch(`${gw.url}/assets/app.css`);
  assert.equal(css.status, 200);
  assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal(css.headers.get("cache-control"), "public, max-age=31536000, immutable");

  assert.ok(
    logs.some((line) => line.includes(`nexuscore gateway listening on ${gw.url}`)),
    "启动日志应包含监听地址",
  );
});

test("2. 路径穿越 / 越界符号链接不返回 renderer 外文件", async (t) => {
  const { root, rendererDir, dataDir } = makeRenderer(t);
  let symlinkCreated = false;
  try {
    fs.symlinkSync(
      path.join(root, "secret.txt"),
      path.join(rendererDir, "assets", "leak.txt"),
      "file",
    );
    symlinkCreated = true;
  } catch {
    // 没有创建符号链接的权限时跳过该项（其余穿越向量仍强制校验）。
  }
  const gw = await startGateway({ dataDir, rendererDir, log: () => {} });
  t.after(() => gw.close());

  const attempts = [
    "/assets/..%2f..%2fsecret.txt",
    "/assets/%2e%2e/%2e%2e/secret.txt",
    "/host.html/../../x",
    "/host.html/..%2f..%2fsecret.txt",
    "/assets/..\\..\\secret.txt",
    "/assets/%2e%2e%5c%2e%2e%5csecret.txt",
    "/assets/app.js%00.png",
    "/assets//../secret.txt",
    "/../../secret.txt",
  ];
  if (symlinkCreated) attempts.push("/assets/leak.txt");

  for (const reqPath of attempts) {
    const res = await rawRequest({ port: gw.port, path: reqPath });
    assert.ok([400, 404].includes(res.status), `${reqPath} 应返回 400/404，实际 ${res.status}`);
    assert.ok(!res.body.includes("TOP-SECRET"), `${reqPath} 泄漏了 renderer 外文件`);
  }
  const missing = await rawRequest({ port: gw.port, path: "/assets/missing.js" });
  assert.equal(missing.status, 404);
});

test("3. /api/* 代理：注入 Bearer、覆盖 Host、保留 query、透传响应与 PUT 请求体", async (t) => {
  const { rendererDir, dataDir } = makeRenderer(t);
  const upstream = await startFakeUpstream(t);
  writeServerJson(dataDir, { host: "127.0.0.1", port: upstream.port, token: "test-token-123" });
  const gw = await startGateway({ dataDir, rendererDir, log: () => {} });
  t.after(() => gw.close());

  const res = await fetch(`${gw.url}/api/echo?alpha=1&beta=two`, {
    headers: { Authorization: "Bearer evil", "X-Custom": "keep-me" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  const body = await res.json();
  assert.equal(body.auth, "Bearer test-token-123");
  assert.equal(body.host, `127.0.0.1:${upstream.port}`);
  assert.equal(body.url, "/api/echo?alpha=1&beta=two");

  const recorded = upstream.state.apiRequests.at(-1);
  assert.equal(recorded.headers["authorization"], "Bearer test-token-123");
  assert.equal(recorded.headers["host"], `127.0.0.1:${upstream.port}`);
  assert.equal(recorded.headers["x-custom"], "keep-me");
  assert.ok(!JSON.stringify(recorded.headers).includes("evil"), "伪造的 Authorization 不应到达上游");

  // 不带 query 的普通 GET 也走代理
  const plain = await fetch(`${gw.url}/api/echo`, {
    headers: { Authorization: "Bearer evil" },
  });
  const plainBody = await plain.json();
  assert.equal(plainBody.auth, "Bearer test-token-123");
  assert.equal(plainBody.url, "/api/echo");

  // PUT 请求体流式管道完整（300KB 负载）
  const putPayload = JSON.stringify({ message: "管道完整", data: "x".repeat(300 * 1024) });
  const putRes = await fetch(`${gw.url}/api/echo?mode=put`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: "Bearer evil" },
    body: putPayload,
  });
  assert.equal(putRes.status, 200);
  const putBody = await putRes.json();
  assert.equal(putBody.method, "PUT");
  assert.equal(putBody.auth, "Bearer test-token-123");
  assert.equal(putBody.url, "/api/echo?mode=put");
  assert.equal(putBody.body.length, putPayload.length);
  assert.equal(putBody.body, putPayload);
  const putRecorded = upstream.state.apiRequests.at(-1);
  assert.equal(putRecorded.headers["authorization"], "Bearer test-token-123");
  assert.equal(putRecorded.headers["content-type"], "application/json");
});

test("4. server.json 缺失/损坏/非法/上游不可达 → 502 错误信封，WS 升级被销毁", async (t) => {
  const { rendererDir, dataDir } = makeRenderer(t);
  const gw = await startGateway({ dataDir, rendererDir, log: () => {} });
  t.after(() => gw.close());

  const check502 = async (label) => {
    const res = await fetch(`${gw.url}/api/v1/runtime`);
    assert.equal(res.status, 502, `${label}: 应返回 502`);
    assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.equal(body.error.code, "NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE");
    assert.equal(body.error.message, "未连接到本地服务");
    assert.ok(
      typeof body.error.hint === "string" && body.error.hint.includes("runtime/server.json"),
    );
    assert.deepEqual(body.error.details, {});

    const ws = await wsUpgradeRequest({ port: gw.port, path: "/ws?after_seq=1" });
    assert.equal(ws.upgraded, false, `${label}: WS 升级应被销毁`);
  };

  await check502("server.json 缺失");

  writeServerJson(dataDir, "{ not valid json");
  await check502("server.json 损坏");

  writeServerJson(dataDir, { port: 0, token: "t" });
  await check502("port 非法");

  writeServerJson(dataDir, { port: 43110, token: "" });
  await check502("token 为空");

  // 合法 server.json 但上游端口不可达
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const deadPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  writeServerJson(dataDir, { host: "127.0.0.1", port: deadPort, token: "valid-token" });

  const res = await fetch(`${gw.url}/api/echo`);
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.error.code, "NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE");

  // /api/* 不使用静态回退：POST /api/* 同样走代理并返回 502 信封
  const post = await rawRequest({ port: gw.port, method: "POST", path: "/api/anything", body: "{}" });
  assert.equal(post.status, 502);
  assert.equal(post.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(JSON.parse(post.body).error.code, "NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE");
});

test("5. /ws 代理：保留 after_seq、删除客户端 token、仅注入一份 runtime token", async (t) => {
  const { rendererDir, dataDir } = makeRenderer(t);
  const upstream = await startFakeUpstream(t);
  writeServerJson(dataDir, { host: "127.0.0.1", port: upstream.port, token: "test-token-123" });
  const gw = await startGateway({ dataDir, rendererDir, log: () => {} });
  t.after(() => gw.close());

  const result = await wsUpgradeRequest({ port: gw.port, path: "/ws?after_seq=5&token=client" });
  assert.equal(result.upgraded, true);
  assert.equal(result.status, 101);
  assert.match(result.data, /^echo:\/ws\?/);
  assert.ok(result.data.includes("after_seq=5"));
  assert.ok(result.data.includes("token=test-token-123"));
  assert.ok(!result.data.includes("token=client"));

  const first = upstream.state.wsRequests.at(-1);
  assert.ok(first.url.startsWith("/ws?"), first.url);
  const params = new URL(first.url, "http://127.0.0.1").searchParams;
  assert.equal(params.get("after_seq"), "5");
  assert.equal(params.get("token"), "test-token-123");
  assert.equal(params.getAll("token").length, 1);
  assert.equal(first.headers["host"], `127.0.0.1:${upstream.port}`);
  assert.ok(!first.url.includes("client"));
  assert.ok(!JSON.stringify(first.headers).includes("client"));

  // 不带 token 的客户端请求也补齐 token
  const plain = await wsUpgradeRequest({ port: gw.port, path: "/ws?after_seq=9" });
  assert.equal(plain.upgraded, true);
  const plainUrl = new URL(upstream.state.wsRequests.at(-1).url, "http://127.0.0.1");
  assert.equal(plainUrl.searchParams.get("after_seq"), "9");
  assert.equal(plainUrl.searchParams.get("token"), "test-token-123");
  assert.equal(plainUrl.searchParams.getAll("token").length, 1);

  // 多个 token 参数（含 URL 编码键名）全部被删，只剩一份 runtime token
  const forged = await wsUpgradeRequest({
    port: gw.port,
    path: "/ws?token=a&after_seq=7&token=b&%74oken=c",
  });
  assert.equal(forged.upgraded, true);
  const forgedRaw = upstream.state.wsRequests.at(-1).url;
  assert.equal((forgedRaw.match(/token=/g) ?? []).length, 1, forgedRaw);
  const forgedParams = new URL(forgedRaw, "http://127.0.0.1").searchParams;
  assert.equal(forgedParams.get("after_seq"), "7");
  assert.equal(forgedParams.get("token"), "test-token-123");

  // 非 /ws 的 upgrade 请求被销毁，不会到达上游
  const other = await wsUpgradeRequest({ port: gw.port, path: "/other?token=x" });
  assert.equal(other.upgraded, false);
  assert.equal(upstream.state.wsRequests.length, 3);
});

test("6. 子进程托管：不向 runtime 传 NEXUSCORE_AUTH_TOKEN，close() 终止子进程且幂等", async (t) => {
  const { root, rendererDir, dataDir } = makeRenderer(t);
  const runtimeDir = path.join(root, "fake-runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  const runtimeEntry = path.join(runtimeDir, "fake-runtime.cjs");
  fs.writeFileSync(runtimeEntry, FAKE_RUNTIME_SOURCE, "utf8");

  const gw = await startGateway({
    dataDir,
    rendererDir,
    runtimeDir,
    runtimeEntry,
    spawnRuntime: true,
    // 故意在外部环境里放一个 NEXUSCORE_AUTH_TOKEN，验证网关不会传给 runtime 子进程
    env: { NEXUSCORE_AUTH_TOKEN: "must-not-leak-to-child" },
    log: () => {},
  });
  t.after(() => gw.close());

  const deadline = Date.now() + 10000;
  let childEnv = null;
  while (Date.now() < deadline) {
    try {
      childEnv = JSON.parse(fs.readFileSync(path.join(dataDir, "child-env.json"), "utf8"));
      break;
    } catch {
      await delay(50);
    }
  }
  assert.ok(childEnv, "假 runtime 应写出 child-env.json");

  // 假 runtime 在 server.listen 成功后才原子写出 runtime/server.json，而网关本地模式每次请求现读该文件；
  // 先等 server.json 落地再发 /api/* 请求，消除「子进程已启动但尚未写出 server.json」的启动时序竞争（偶发 502）。
  const serverJsonPath = path.join(dataDir, "runtime", "server.json");
  const serverDeadline = Date.now() + 10000;
  while (Date.now() < serverDeadline && !fs.existsSync(serverJsonPath)) {
    await delay(25);
  }
  assert.ok(fs.existsSync(serverJsonPath), "假 runtime 应写出 runtime/server.json");

  assert.ok(!childEnv.keys.includes("NEXUSCORE_AUTH_TOKEN"), "子进程不应收到 NEXUSCORE_AUTH_TOKEN");
  assert.equal(childEnv.dataDir, dataDir);
  assert.equal(childEnv.host, "127.0.0.1");
  assert.equal(childEnv.port, "0");
  assert.ok(!fs.existsSync(path.join(dataDir, "auth-token-leaked.txt")));

  const gatewayInfo = JSON.parse(
    fs.readFileSync(path.join(dataDir, "runtime", "gateway.json"), "utf8"),
  );
  assert.equal(typeof gatewayInfo.runtime_pid, "number");
  const childPid = gatewayInfo.runtime_pid;
  assert.notEqual(childPid, process.pid);
  assert.equal(gatewayInfo.pid, process.pid);

  const res = await fetch(`${gw.url}/api/echo?via=child`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.auth, "Bearer child-runtime-token-789");
  assert.equal(body.url, "/api/echo?via=child");
  assert.equal(body.pid, childPid);

  // 网关启动时自己生成的子进程确实活着
  assert.doesNotThrow(() => process.kill(childPid, 0));

  await gw.close();
  await gw.close(); // 幂等
  const exited = await waitForPidExit(childPid, 8000);
  assert.equal(exited, true, `runtime 子进程 ${childPid} 应在 close() 后退出`);
  await assert.rejects(() => fetch(`${gw.url}/api/echo`));
});

test("7. 静态 HEAD 无 body、非 GET/HEAD 返回 405、未知路径与目录 404", async (t) => {
  const { rendererDir, dataDir } = makeRenderer(t);
  const gw = await startGateway({ dataDir, rendererDir, log: () => {} });
  t.after(() => gw.close());

  const headRes = await rawRequest({ port: gw.port, method: "HEAD", path: "/host.html" });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.body, "");
  assert.equal(
    Number(headRes.headers["content-length"]),
    fs.statSync(path.join(rendererDir, "host.html")).size,
  );
  assert.equal(headRes.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(headRes.headers["cache-control"], "no-store");

  const headRoot = await rawRequest({ port: gw.port, method: "HEAD", path: "/" });
  assert.equal(headRoot.status, 302);
  assert.equal(headRoot.headers["location"], "/host.html");
  assert.equal(headRoot.body, "");

  for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
    const r = await rawRequest({ port: gw.port, method, path: "/host.html" });
    assert.equal(r.status, 405, `${method} /host.html → ${r.status}`);
    assert.equal(r.headers["allow"], "GET, HEAD");
  }

  for (const p of [
    "/nope.txt",
    "/host.htm",
    "/assets",
    "/assets/",
    "/ws",
    "/secret.txt",
    "/favicon.ico",
  ]) {
    const r = await rawRequest({ port: gw.port, path: p });
    assert.equal(r.status, 404, `${p} → ${r.status}`);
    assert.ok(!r.body.includes("TOP-SECRET"), `${p} 不应泄漏 renderer 外文件`);
    assert.ok(!r.body.includes("nexuscore-fake-app"), `${p} 不应回落到资源文件`);
  }
});

test("8. 真实 renderer/dist：/ 跳转 host.html、哈希资源 immut 缓存、无目录列表", async (t) => {
  // pretest 会先构建 renderer；dist 还缺说明构建接线断了，必须红，不许 skip 藏起来。
  assert.ok(
    fs.existsSync(path.join(REAL_RENDERER_DIST, "host.html")),
    "apps/desktop/renderer/dist/host.html 不存在：gateway pretest 应先构建 @nexuscore/renderer",
  );
  const dataDir = path.join(makeTempDir(t), "data");
  const gw = await startGateway({ dataDir, rendererDir: REAL_RENDERER_DIST, log: () => {} });
  t.after(() => gw.close());

  const root = await fetch(`${gw.url}/`, { redirect: "manual" });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "/host.html");

  const host = await fetch(`${gw.url}/host.html`);
  assert.equal(host.status, 200);
  const html = await host.text();
  assert.match(html, /<div id="host-root">/);

  const assetMatch = html.match(/(?:src|href)="(\/assets\/[^"]+)"/);
  assert.ok(assetMatch, "host.html 应引用 /assets/* 资源");
  const asset = await fetch(`${gw.url}${assetMatch[1]}`);
  assert.equal(asset.status, 200);
  assert.ok(
    [
      "text/javascript; charset=utf-8",
      "text/css; charset=utf-8",
      "image/svg+xml",
      "application/json; charset=utf-8",
    ].includes(asset.headers.get("content-type")),
    `资源 Content-Type 异常：${asset.headers.get("content-type")}`,
  );
  assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable");

  assert.equal((await rawRequest({ port: gw.port, path: "/assets/" })).status, 404);
  assert.equal((await rawRequest({ port: gw.port, path: "/assets/missing-xyz.js" })).status, 404);
});

test("9. 远程模式 HTTP：注入远程 Bearer、覆盖 Host、保留 query，gateway.json 不含 token 且不 spawn runtime", async (t) => {
  const { root, rendererDir, dataDir } = makeRenderer(t);
  const upstream = await startFakeUpstream(t);
  // 放一个会写标记文件的假 runtime：验证远程模式即使给了 runtimeDir/spawnRuntime 也不会启动它。
  const runtimeDir = path.join(root, "fake-runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  const runtimeEntry = path.join(runtimeDir, "fake-runtime.cjs");
  fs.writeFileSync(
    runtimeEntry,
    `require("node:fs").writeFileSync(${JSON.stringify(path.join(root, "runtime-spawned.txt"))}, "spawned");\n`,
    "utf8",
  );
  const logs = [];
  const gw = await startGateway({
    dataDir,
    rendererDir,
    remoteUrl: `http://127.0.0.1:${upstream.port}/`,
    remoteToken: "remote-token-xyz",
    // 即便设置了 runtimeDir/spawnRuntime，远程模式也必须忽略并保持不 spawn。
    runtimeDir,
    runtimeEntry,
    spawnRuntime: true,
    env: cleanRemoteEnv({ NEXUSCORE_RUNTIME_DIR: runtimeDir }),
    log: (line) => logs.push(line),
  });
  t.after(() => gw.close());
  assert.equal(gw.mode, "remote");

  const res = await fetch(`${gw.url}/api/echo?alpha=1&beta=two`, {
    headers: { Authorization: "Bearer client-forged", "X-Custom": "keep-me" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  const body = await res.json();
  assert.equal(body.auth, "Bearer remote-token-xyz");
  assert.equal(body.host, `127.0.0.1:${upstream.port}`);
  assert.equal(body.url, "/api/echo?alpha=1&beta=two");

  const recorded = upstream.state.apiRequests.at(-1);
  assert.equal(recorded.headers["authorization"], "Bearer remote-token-xyz");
  assert.equal(recorded.headers["host"], `127.0.0.1:${upstream.port}`);
  assert.equal(recorded.headers["x-custom"], "keep-me");
  assert.ok(
    !JSON.stringify(recorded.headers).includes("client-forged"),
    "客户端伪造的 Authorization 不应到达上游",
  );

  // PUT 请求体流式管道同样经远程代理转发。
  const putPayload = JSON.stringify({ message: "远程管道完整", data: "y".repeat(128 * 1024) });
  const putRes = await fetch(`${gw.url}/api/echo?mode=put`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: "Bearer client-forged" },
    body: putPayload,
  });
  assert.equal(putRes.status, 200);
  const putBody = await putRes.json();
  assert.equal(putBody.method, "PUT");
  assert.equal(putBody.auth, "Bearer remote-token-xyz");
  assert.equal(putBody.url, "/api/echo?mode=put");
  assert.equal(putBody.body, putPayload);

  // gateway.json：写 mode/remote_url，不写 token，runtime_pid 为 null。
  const gatewayRaw = fs.readFileSync(path.join(dataDir, "runtime", "gateway.json"), "utf8");
  const info = JSON.parse(gatewayRaw);
  assert.equal(info.mode, "remote");
  assert.equal(info.remote_url, `http://127.0.0.1:${upstream.port}`);
  assert.equal(info.pid, process.pid);
  assert.equal(info.runtime_pid, null);
  assert.ok(!gatewayRaw.includes("remote-token-xyz"), "gateway.json 不得包含 token");
  assert.ok(!fs.existsSync(path.join(dataDir, "runtime", "server.json")));

  // 日志提示 remote mode 且不泄露 token；未 spawn runtime（无子进程、无标记文件）。
  assert.ok(logs.some((line) => line.includes("remote mode")));
  assert.ok(!logs.join("\n").includes("remote-token-xyz"), "日志不得泄露 token");
  await delay(250);
  assert.ok(
    !fs.existsSync(path.join(root, "runtime-spawned.txt")),
    "远程模式不得 spawn runtime 子进程",
  );
});

test("10. 远程不可达：/api/* 返回 502 兼容错误信封（details.upstream=remote），WS 升级被销毁", async (t) => {
  const { rendererDir, dataDir } = makeRenderer(t);
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const deadPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const gw = await startGateway({
    dataDir,
    rendererDir,
    remoteUrl: `http://127.0.0.1:${deadPort}`,
    remoteToken: "remote-token-xyz",
    env: cleanRemoteEnv(),
    log: () => {},
  });
  t.after(() => gw.close());

  const res = await fetch(`${gw.url}/api/echo`);
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json();
  assert.equal(body.error.code, "NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE");
  assert.equal(body.error.message, "未连接到本地服务");
  assert.match(body.error.hint, /远程/);
  assert.deepEqual(body.error.details, { upstream: "remote" });

  // POST /api/* 同样走远程代理并返回 502 信封。
  const post = await rawRequest({ port: gw.port, method: "POST", path: "/api/anything", body: "{}" });
  assert.equal(post.status, 502);
  assert.equal(post.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(JSON.parse(post.body).error.code, "NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE");

  const ws = await wsUpgradeRequest({ port: gw.port, path: "/ws?after_seq=1" });
  assert.equal(ws.upgraded, false, "远程不可达时 WS 升级应被销毁");

  // 远程模式下静态界面仍由本地网关提供。
  const host = await fetch(`${gw.url}/host.html`);
  assert.equal(host.status, 200);
  assert.match(await host.text(), /<div id="host-root">/);
});

test("11. 远程模式 /ws 代理：注入远程 token、保留 after_seq、清除伪造 token、客户端收到上游回写", async (t) => {
  const { rendererDir, dataDir } = makeRenderer(t);
  const upstream = await startFakeUpstream(t);
  const gw = await startGateway({
    dataDir,
    rendererDir,
    remoteUrl: `http://127.0.0.1:${upstream.port}`,
    remoteToken: "remote-token-xyz",
    env: cleanRemoteEnv(),
    log: () => {},
  });
  t.after(() => gw.close());

  const result = await wsUpgradeRequest({ port: gw.port, path: "/ws?after_seq=42&token=forged" });
  assert.equal(result.upgraded, true);
  assert.equal(result.status, 101);
  assert.match(result.data, /^echo:\/ws\?/);
  assert.ok(result.data.includes("after_seq=42"));
  assert.ok(result.data.includes("token=remote-token-xyz"));
  assert.ok(!result.data.includes("forged"));

  const first = upstream.state.wsRequests.at(-1);
  const params = new URL(first.url, "http://127.0.0.1").searchParams;
  assert.equal(params.get("after_seq"), "42");
  assert.equal(params.get("token"), "remote-token-xyz");
  assert.equal(params.getAll("token").length, 1);
  assert.equal(first.headers["host"], `127.0.0.1:${upstream.port}`);
  assert.ok(!JSON.stringify(first.headers).includes("forged"));

  // 客户端未带 token 时也补齐远程 token，并保留 after_seq。
  const plain = await wsUpgradeRequest({ port: gw.port, path: "/ws?after_seq=9" });
  assert.equal(plain.upgraded, true);
  const plainParams = new URL(
    upstream.state.wsRequests.at(-1).url,
    "http://127.0.0.1",
  ).searchParams;
  assert.equal(plainParams.get("after_seq"), "9");
  assert.equal(plainParams.get("token"), "remote-token-xyz");
  assert.equal(plainParams.getAll("token").length, 1);
});

test("12. remote.json 读取：无 env/options 进入远程模式；env 优先；损坏/缺 token/非法字段抛错；forceLocal 忽略", async (t) => {
  const { rendererDir, dataDir } = makeRenderer(t);
  const upstream = await startFakeUpstream(t);
  fs.mkdirSync(dataDir, { recursive: true });
  const remoteFile = path.join(dataDir, "remote.json");
  fs.writeFileSync(
    remoteFile,
    JSON.stringify({ url: `http://127.0.0.1:${upstream.port}/`, token: "remote-token-xyz" }),
    { encoding: "utf8", mode: 0o600 },
  );
  const env = cleanRemoteEnv({ NEXUSCORE_DATA_DIR: dataDir });

  // 1) 不传 remoteUrl/remoteToken，仅靠 remote.json 进入远程模式。
  const gw = await startGateway({ env, rendererDir, log: () => {} });
  t.after(() => gw.close());
  assert.equal(gw.mode, "remote");
  const res = await fetch(`${gw.url}/api/echo?from=file`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.auth, "Bearer remote-token-xyz");
  assert.equal(body.url, "/api/echo?from=file");
  const gatewayRaw = fs.readFileSync(path.join(dataDir, "runtime", "gateway.json"), "utf8");
  const info = JSON.parse(gatewayRaw);
  assert.equal(info.mode, "remote");
  assert.equal(info.remote_url, `http://127.0.0.1:${upstream.port}`);
  assert.ok(!gatewayRaw.includes("remote-token-xyz"), "gateway.json 不得包含 token");
  await gw.close();

  // 2) 环境变量优先于 remote.json（仅覆盖 token）。
  const gw2 = await startGateway({
    env: { ...env, NEXUSCORE_REMOTE_TOKEN: "env-token-overrides" },
    rendererDir,
    log: () => {},
  });
  t.after(() => gw2.close());
  const body2 = await (await fetch(`${gw2.url}/api/echo`)).json();
  assert.equal(body2.auth, "Bearer env-token-overrides");
  await gw2.close();

  // 3) remote.json 损坏 / 缺 token / 缺 url / insecure 非布尔 / 协议非法 → 启动抛错，不静默回退本地。
  const badCases = [
    ["损坏 JSON", "{ not valid json", /remote\.json/],
    ["缺 token", JSON.stringify({ url: "http://127.0.0.1:43110" }), /token/],
    ["token 为空", JSON.stringify({ url: "http://127.0.0.1:43110", token: "   " }), /token/],
    ["缺 url", JSON.stringify({ token: "t" }), /url/],
    [
      "insecure 非布尔",
      JSON.stringify({ url: "http://127.0.0.1:43110", token: "t", insecure: "yes" }),
      /insecure/,
    ],
    ["协议非法", JSON.stringify({ url: "ftp://127.0.0.1:43110", token: "t" }), /http/],
    ["顶层非对象", JSON.stringify(["http://127.0.0.1:43110"]), /JSON 对象/],
  ];
  for (const [label, content, pattern] of badCases) {
    const dir = makeTempDir(t, "CT6-BE-04-");
    fs.writeFileSync(path.join(dir, "remote.json"), content, "utf8");
    assert.throws(
      () =>
        createGateway({
          env: cleanRemoteEnv({ NEXUSCORE_DATA_DIR: dir }),
          rendererDir,
          log: () => {},
        }),
      (err) => {
        assert.ok(err instanceof Error, `${label}: 应抛出 Error`);
        assert.match(err.message, pattern, `${label}: ${err.message}`);
        return true;
      },
      `${label} 应启动失败`,
    );
  }
  // createGateway 抛错经 startGateway 也应 reject。
  const rejectDir = makeTempDir(t, "CT6-BE-04-");
  fs.writeFileSync(path.join(rejectDir, "remote.json"), "{ broken", "utf8");
  await assert.rejects(() =>
    startGateway({
      env: cleanRemoteEnv({ NEXUSCORE_DATA_DIR: rejectDir }),
      rendererDir,
      log: () => {},
    }),
  );

  // 4) forceLocal 忽略 remote.json（即使内容损坏也回到本地模式）。
  const brokenDir = makeTempDir(t, "CT6-BE-04-");
  fs.writeFileSync(path.join(brokenDir, "remote.json"), "{ broken", "utf8");
  const forced = createGateway({
    env: cleanRemoteEnv({ NEXUSCORE_DATA_DIR: brokenDir }),
    rendererDir,
    forceLocal: true,
    log: () => {},
  });
  assert.equal(forced.mode, "local");
  await forced.close();
});

test("13. 远程选项解析：非法协议/缺 token 抛错且不泄露 token；https insecure 各来源被接受并告警", async (t) => {
  const { rendererDir, dataDir } = makeRenderer(t);
  const env = cleanRemoteEnv();
  const secret = "secret-token-should-not-leak";

  // 非法协议 / 无法解析 / 带凭据 / 带查询串（options 或 env）→ 抛错且不回显 token。
  const badOptions = [
    { env, remoteUrl: "ftp://nexus.example.com", remoteToken: secret },
    {
      env: { ...env, NEXUSCORE_REMOTE_URL: "ftp://nexus.example.com", NEXUSCORE_REMOTE_TOKEN: secret },
    },
    { env, remoteUrl: "not-a-url", remoteToken: secret },
    { env, remoteUrl: "https://user:pass@nexus.example.com", remoteToken: secret },
    { env, remoteUrl: "https://nexus.example.com/?x=1", remoteToken: secret },
  ];
  for (const options of badOptions) {
    assert.throws(
      () => createGateway({ dataDir, rendererDir, log: () => {}, ...options }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.ok(
          !err.message.includes(secret) && !err.message.includes("pass"),
          `错误信息不得泄露凭据：${err.message}`,
        );
        return true;
      },
    );
  }
  // 远程 URL 已设置但 token 为空 → 报错；仅 token 无 URL → 报错。
  assert.throws(
    () =>
      createGateway({
        dataDir,
        rendererDir,
        remoteUrl: "https://nexus.example.com",
        remoteToken: "",
        env,
        log: () => {},
      }),
    /token/,
  );
  assert.throws(
    () =>
      createGateway({
        dataDir,
        rendererDir,
        env: { ...env, NEXUSCORE_REMOTE_URL: "https://nexus.example.com" },
        log: () => {},
      }),
    /token/,
  );
  assert.throws(
    () => createGateway({ dataDir, rendererDir, remoteToken: "only-token", env, log: () => {} }),
    /远程地址/,
  );

  // https 自签场景不要求真实握手：只断言 insecure 各来源被解析接受且日志告警（默认严格不告警）。
  const cases = [
    {
      label: "options.remoteInsecure=true",
      options: {
        remoteUrl: "https://nexus.example.com/",
        remoteToken: "insecure-opt-token-1",
        remoteInsecure: true,
      },
      env,
      expectWarn: true,
    },
    {
      label: "env NEXUSCORE_REMOTE_INSECURE=1",
      options: { remoteUrl: "https://nexus.example.com/", remoteToken: "insecure-opt-token-2" },
      env: { ...env, NEXUSCORE_REMOTE_INSECURE: "1" },
      expectWarn: true,
    },
    {
      label: "env NEXUSCORE_REMOTE_INSECURE=true",
      options: { remoteUrl: "https://nexus.example.com/", remoteToken: "insecure-opt-token-3" },
      env: { ...env, NEXUSCORE_REMOTE_INSECURE: "true" },
      expectWarn: true,
    },
    {
      label: "默认严格校验",
      options: { remoteUrl: "https://nexus.example.com/", remoteToken: "insecure-opt-token-4" },
      env,
      expectWarn: false,
    },
  ];
  for (const item of cases) {
    const logs = [];
    const gw = createGateway({
      dataDir,
      rendererDir,
      env: item.env,
      log: (line) => logs.push(line),
      ...item.options,
    });
    try {
      assert.equal(gw.mode, "remote", item.label);
      const joined = logs.join("\n");
      assert.ok(joined.includes("remote mode"), `${item.label}: 应打印 remote mode`);
      assert.ok(
        joined.includes("https://nexus.example.com"),
        `${item.label}: 日志应包含规范化后的 origin（已去掉末尾 /）`,
      );
      assert.ok(!joined.includes("https://nexus.example.com/"), `${item.label}: URL 末尾 / 应被去掉`);
      assert.equal(
        joined.includes("NEXUSCORE_REMOTE_INSECURE"),
        item.expectWarn,
        `${item.label}: insecure 告警`,
      );
      assert.ok(!joined.includes(item.options.remoteToken), `${item.label}: 日志不得泄露 token`);
    } finally {
      await gw.close();
    }
  }
});
