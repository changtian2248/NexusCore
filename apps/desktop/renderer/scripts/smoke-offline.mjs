#!/usr/bin/env node
/**
 * NexusCore 渲染进程离线兜底冒烟（先起 Vite，后端尚未启动 / server.json 不存在）：
 *  1. 用空临时数据目录启动 Vite dev（默认 5173，NEXUSCORE_VITE_PORT 可换），此时 server.json 不存在；
 *  2. 经代理 GET /api/v1/health → 502 + 错误信封；WS 升级被拒绝；
 *  3. 无头浏览器加载页面 → 渲染「未连接到本地服务」兜底页（不白屏、不抛堆栈）；
 *  4. 再启动后端（同 dataDir，非默认端口，自动生成 server.json）→ 代理自动恢复 200、
 *     WS 收到 ready；浏览器重新加载后进入正常界面（本地服务 · 已连接、工作台总览、侧栏执行器列表对 API 真值）。
 *
 * 用法（仓库根目录）：node apps/desktop/renderer/scripts/smoke-offline.mjs
 * 状态（D17）：跨平台，进 CI 的 smoke 步骤；没装浏览器时浏览器校验明确 SKIP。
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  domCheck,
  findBrowser,
  harnessPanelCheck,
  headlessBrowserArgs,
  killTree,
  processGroupOptions,
  saveDomDump,
  spawnVite,
  vitePortFromEnv,
} from "./_e2e-helpers.mjs";

const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const SERVER_ENTRY = path.join(ROOT, "apps", "server", "dist", "main.js");
const VITE_PORT = vitePortFromEnv();
const VITE_URL = `http://127.0.0.1:${VITE_PORT}`;
const WS_URL = `ws://127.0.0.1:${VITE_PORT}`;
const HOME_NEXUSCORE = path.join(os.homedir(), ".nexuscore");
const START_PORT = Number(process.env["NEXUSCORE_SMOKE_PORT"] ?? "43128");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
const failures = [];

function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  [PASS] ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`  [FAIL] ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function section(title) {
  console.log(`\n== ${title} ==`);
}


async function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

async function findFreePort(start) {
  for (let port = start; port < start + 40; port += 1) {
    if (await isPortFree(port)) return port;
  }
  throw new Error("找不到空闲端口");
}

function startBackend(dataDir, port) {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: ROOT,
    env: { ...process.env, NEXUSCORE_DATA_DIR: dataDir, NEXUSCORE_PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
    ...processGroupOptions(),
  });
  child.stdout.resume();
  child.stderr.resume();
  return child;
}

async function waitForBackend(port, dataDir, timeoutMs = 20000) {
  const runtimeFile = path.join(dataDir, "runtime", "server.json");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const runtime = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
      if (!runtime.token && runtime.token_file) runtime.token = fs.readFileSync(path.join(path.dirname(runtimeFile), runtime.token_file), "utf8").trim(); // C5：令牌单独放
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`, {
        headers: { Authorization: `Bearer ${runtime.token}` },
      });
      if (res.ok) return runtime;
    } catch {
      /* 继续等 */
    }
    await sleep(150);
  }
  throw new Error("后端启动超时");
}

function startVite(dataDir) {
  const child = spawnVite(ROOT, dataDir, VITE_PORT);
  child.stdout.resume();
  child.stderr.resume();
  return child;
}

async function waitForVite(timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${VITE_URL}/`);
      if (res.ok) return await res.text();
    } catch {
      /* 继续等 */
    }
    await sleep(250);
  }
  throw new Error("Vite dev 启动超时");
}

async function call(method, pathname, body) {
  const res = await fetch(`${VITE_URL}${pathname}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

function openWs(url) {
  return new Promise((resolve) => {
    const state = { url, messages: [], closed: false, errored: false, ws: null };
    const waiters = new Set();
    const notify = () => {
      for (const waiter of [...waiters]) waiter();
    };
    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      resolve({ ...state, closed: true, errored: true, waitUntil: async () => null, close() {} });
      return;
    }
    state.ws = ws;
    ws.addEventListener("message", (event) => {
      try {
        state.messages.push(JSON.parse(String(event.data)));
      } catch {
        /* ignore */
      }
      notify();
    });
    ws.addEventListener("close", () => {
      state.closed = true;
      notify();
    });
    ws.addEventListener("error", () => {
      state.errored = true;
      notify();
    });
    state.waitUntil = (predicate, timeoutMs, label) =>
      new Promise((resolveWait, rejectWait) => {
        const checkNow = () => {
          const result = predicate(state);
          if (result) {
            cleanup();
            resolveWait(result);
          } else if (state.closed) {
            cleanup();
            rejectWait(new Error(`WS 已关闭：${label}`));
          }
        };
        const cleanup = () => {
          clearTimeout(timer);
          waiters.delete(checkNow);
        };
        const timer = setTimeout(() => {
          cleanup();
          rejectWait(new Error(`等待超时：${label}`));
        }, timeoutMs);
        waiters.add(checkNow);
        checkNow();
      });
    state.close = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };
    resolve(state);
  });
}


function dumpDom(browserPath) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexuscore-headless-"));
  try {
    const result = spawnSync(
      browserPath,
      [
        "--headless=new",
        ...headlessBrowserArgs(),
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--hide-scrollbars",
        "--window-size=1440,960",
        `--user-data-dir=${profileDir}`,
        "--virtual-time-budget=7000",
        "--dump-dom",
        `${VITE_URL}/`,
      ],
      { encoding: "utf8", timeout: 120000, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
    );
    return result.stdout ?? "";
  } finally {
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* 忽略临时目录占用 */
    }
  }
}

async function main() {
  const homeExistedBefore = fs.existsSync(HOME_NEXUSCORE);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexuscore-offline-"));
  console.log(`数据目录（临时）：${dataDir}`);
  let vite = null;
  let backend = null;
  let port = null;

  try {
    if (!(await isPortFree(VITE_PORT))) throw new Error("Vite 端口已被占用（可用 NEXUSCORE_VITE_PORT 换一个）");
    port = await findFreePort(START_PORT);

    vite = startVite(dataDir);
    await waitForVite();

    section("1. 后端未启动（server.json 不存在）");
    const healthDown = await call("GET", "/api/v1/health");
    check(
      "经代理 GET /api/v1/health → 502 + 错误信封",
      healthDown.status === 502 && healthDown.json?.error?.code === "NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE" && healthDown.json?.error?.message === "未连接到本地服务",
      `HTTP ${healthDown.status}`,
    );

    const wsDown = await openWs(`${WS_URL}/ws?after_seq=0`);
    let wsRejected = false;
    try {
      await wsDown.waitUntil((s) => (s.closed || s.errored ? { ok: true } : null), 5000, "WS 被拒绝");
      wsRejected = !wsDown.messages.some((m) => m.type === "ready");
    } catch {
      wsRejected = false;
    }
    check("经代理 WS 升级被拒绝（无 ready）", wsRejected);

    const browserPath = findBrowser();
    if (browserPath === null) {
      // 本地没浏览器可以跳，CI 不行：runner 预装 Chrome，找不到说明
      // findBrowser 或环境坏了。第一阶段浏览器校验一直 SKIP，才让过期
      // 断言和离线真 bug 一起躲到第一次 CI 真跑。
      if (process.env["CI"]) check("CI 上必须真跑浏览器校验（没找到 Edge / Chrome）", false);
      else console.log("  [SKIP] 未找到 Edge / Chrome，跳过无头浏览器离线页校验");
    } else {
      const domOffline = dumpDom(browserPath);
      saveDomDump("smoke-offline.html", domOffline);
      check("离线兜底页渲染（不白屏）：app-shell 骨架存在", domOffline.includes("app-shell") && domOffline.includes("class=\"sidebar\""), `DOM ${domOffline.length} 字符`);
      check(
        "离线页显示「未连接到本地服务」+ 每 2 秒自动重试文案 + 立即重试按钮",
        domOffline.includes("未连接到本地服务") &&
          domOffline.includes("界面每 2 秒自动重试，无需刷新页面") &&
          domOffline.includes("重试中") &&
          domOffline.includes("立即重试"),
      );
      // 这条在第一次 CI 真跑时红的是真 bug，不是断言过期：useNexus 离线时
      // 明明记了 harnessesError，Sidebar 却没收到这个 prop，空列表一律说
      // 「暂无已注册执行器」——列表没加载成功和没注册是两回事。产品修了，
      // 这里再钉死不许退回去。
      const offlineSidebar = domCheck(domOffline, {
        includes: ["本地服务 · 未连接", "还没有会话", "执行器列表加载失败"],
        excludes: ["暂无已注册执行器"],
      });
      check(
        "离线时侧栏状态：本地服务 · 未连接 / 还没有会话 / 执行器列表加载失败（不是暂无已注册）",
        offlineSidebar.ok,
        offlineSidebar.detail,
      );
    }

    section("2. 后端随后启动（同 dataDir，Vite 未重启）");
    backend = startBackend(dataDir, port);
    const runtime = await waitForBackend(port, dataDir);
    check("后端启动并写入 runtime/server.json（非默认端口）", runtime.port === port, `port=${port}`);

    const healthUp = await call("GET", "/api/v1/health");
    check("Vite 代理自动读取新出现的 server.json：/api/v1/health → 200", healthUp.status === 200 && healthUp.json?.status === "ok");

    const wsUp = await openWs(`${WS_URL}/ws?after_seq=0`);
    let gotReady = false;
    try {
      const ready = await wsUp.waitUntil((s) => s.messages.find((m) => m.type === "ready") ?? null, 5000, "ready");
      gotReady = ready.type === "ready";
    } catch {
      gotReady = false;
    }
    wsUp.close();
    check("后端启动后经代理 WS 收到 ready", gotReady);

    if (browserPath !== null) {
      const domOnline = dumpDom(browserPath);
      saveDomDump("smoke-offline-recovered.html", domOnline);
      // 旧断言过期：D12（bc246a8）后冷启动默认进入工作台总览（#desk/overview），
      // 欢迎页「今天，想从哪里开始？」仅在切到 #sessions 且无选中会话时显示。
      // 执行器那半边继续对 API 真值对账，不写死 runner 装了什么。
      const recovered = domCheck(domOnline, {
        includes: [
          "本地服务 · 已连接",
          'data-testid="desk-workspace"',
          'data-desk-panel="overview"',
          "现在在跑",
          "等你处理",
          "执行器健康",
        ],
        excludes: ["界面每 2 秒自动重试，无需刷新页面", "执行器列表加载失败", "模拟执行器 (Mock)", "这一块崩了", "读取失败"],
      });
      check("重新加载页面后进入正常界面（不再显示离线兜底）", recovered.ok, recovered.detail);
      const harnessList = await call("GET", "/api/v1/harnesses");
      const panel = harnessPanelCheck(domOnline, harnessList.json?.harnesses);
      check("恢复后侧栏执行器列表对 API 真值：正式列表不含模拟执行器、未真测不写就绪", panel.ok, panel.detail);
    }
  } finally {
    if (backend) killTree(backend);
    if (vite) killTree(vite);
    await sleep(500);
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  section("3. 清理检查");
  const homeAfter = fs.existsSync(HOME_NEXUSCORE);
  check("未创建 ~/.nexuscore", homeAfter === homeExistedBefore, `before=${homeExistedBefore} after=${homeAfter}`);
  let vitePortFree = false;
  let freePort = false;
  for (let i = 0; i < 30 && !(vitePortFree && freePort); i += 1) {
    vitePortFree = await isPortFree(VITE_PORT);
    freePort = port === null ? true : await isPortFree(port);
    if (!(vitePortFree && freePort)) await sleep(200);
  }
  check("后台进程已清理（Vite 与后端端口均已释放）", vitePortFree && freePort);

  console.log(`\n===== 离线兜底冒烟结果：通过 ${passed} 项，失败 ${failures.length} 项 =====`);
  if (failures.length > 0) {
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("\n离线冒烟脚本异常终止：", error);
  process.exitCode = 1;
});
