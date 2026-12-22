#!/usr/bin/env node
/**
 * NexusCore 渲染进程端到端冒烟脚本（真实后端 + Vite Dev 代理）。
 *
 * 用法（仓库根目录）：
 *   node apps/desktop/renderer/scripts/smoke.mjs
 *
 * 流程：
 *  1. 在系统临时目录建独立数据目录（绝不触碰 ~/.nexuscore），用非默认端口启动后端；
 *  2. 用同一个 NEXUSCORE_DATA_DIR 启动 Vite dev（默认 5173，NEXUSCORE_VITE_PORT 可换，strictPort）；
 *  3. 校验：/ 返回 HTML、/src/main.tsx 可被 Vite 转换、经代理 /api/v1/health 无鉴权头返回 200
 *     （说明代理按请求现读 server.json 注入了 Bearer token 与动态端口）；
 *  4. 用 Node 26 内置 WebSocket 经代理连 /ws?after_seq=0，必须收到 {"type":"ready"}；
 *  5. 经代理创建 mock 会话并跑 4 轮（正常含工具 / [notool] / [fail] / [slow]+cancel），
 *     逐事件验证 WS 收到 user.message / turn.started / 增量 / tool_call / tool_result / usage /
 *     turn.completed / session.updated；并验证锁定后换 harness 返回 409 错误信封；
 *  6. 杀掉后端：代理返回 502 + 错误信封、WS 升级被拒绝；重启后端（新 token）后代理自动恢复 200、
 *     新 WS 带 after_seq 重连成功并能收到新事件；
 *  7. 清理全部子进程、删除临时数据目录，确认 ~/.nexuscore 未被创建。
 * 状态（D17）：跨平台（平台差异在 _e2e-helpers.mjs），进 CI 的 smoke 步骤；没装浏览器时
 *  浏览器渲染校验会明确打印 SKIP，其余校验照跑。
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
const START_PORT = Number(process.env["NEXUSCORE_SMOKE_PORT"] ?? "43127");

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
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}

async function findFreePort(start) {
  for (let port = start; port < start + 40; port += 1) {
    if (await isPortFree(port)) return port;
  }
  throw new Error("找不到空闲端口");
}

function startBackend(dataDir, port) {
  const logs = [];
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: ROOT,
    env: {
      ...process.env,
      NEXUSCORE_DATA_DIR: dataDir,
      NEXUSCORE_PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
    ...processGroupOptions(),
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => logs.push(String(chunk).trimEnd()));
  child.stderr.on("data", (chunk) => logs.push(`[stderr] ${String(chunk).trimEnd()}`));
  return { child, logs };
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
      /* 后端还没起来，继续等 */
    }
    await sleep(150);
  }
  throw new Error("后端启动超时（server.json 未出现或健康检查失败）");
}

function startVite(dataDir) {
  const logs = [];
  const child = spawnVite(ROOT, dataDir, VITE_PORT);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => logs.push(String(chunk).trimEnd()));
  child.stderr.on("data", (chunk) => logs.push(`[stderr] ${String(chunk).trimEnd()}`));
  return { child, logs };
}

async function waitForVite(timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${VITE_URL}/`);
      if (res.ok) return await res.text();
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = String(error);
    }
    await sleep(250);
  }
  throw new Error(`Vite dev 启动超时：${lastError}`);
}

async function call(method, pathname, body) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${VITE_URL}${pathname}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

/** 基于 Node 26 内置 WebSocket 的测试客户端（浏览器侧同样不带 token）。 */
function openWs(url) {
  const state = {
    url,
    messages: [],
    closed: false,
    errored: false,
    closeCode: null,
    ws: null,
  };
  const waiters = new Set();
  const notify = () => {
    for (const waiter of [...waiters]) waiter();
  };
  let ws;
  try {
    ws = new WebSocket(url);
  } catch (error) {
    state.closed = true;
    state.errored = true;
    return state;
  }
  state.ws = ws;
  ws.addEventListener("message", (event) => {
    try {
      state.messages.push(JSON.parse(String(event.data)));
    } catch {
      /* 忽略非 JSON */
    }
    notify();
  });
  ws.addEventListener("close", (event) => {
    state.closed = true;
    state.closeCode = event.code;
    notify();
  });
  ws.addEventListener("error", () => {
    state.errored = true;
    notify();
  });

  state.waitUntil = (predicate, timeoutMs, label) =>
    new Promise((resolve, reject) => {
      const check = () => {
        let result = null;
        try {
          result = predicate(state);
        } catch {
          result = null;
        }
        if (result) {
          cleanup();
          resolve(result);
          return;
        }
        if (state.closed) {
          cleanup();
          reject(new Error(`WS 已关闭，等待失败：${label}`));
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        waiters.delete(check);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`等待超时（${timeoutMs}ms）：${label}`));
      }, timeoutMs);
      waiters.add(check);
      check();
    });

  state.events = () =>
    state.messages.filter((message) => message.type === "event").map((message) => message.event);

  state.waitForEvent = (predicate, label, timeoutMs = 15000) =>
    state.waitUntil((s) => {
      for (const message of s.messages) {
        if (message.type === "event" && message.event && predicate(message.event)) {
          return message.event;
        }
      }
      return null;
    }, timeoutMs, label);

  state.waitForReady = (timeoutMs = 15000) =>
    state.waitUntil(
      (s) => s.messages.find((message) => message.type === "ready") ?? null,
      timeoutMs,
      "ready",
    );

  state.close = () => {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  };

  return state;
}

function typesOf(events) {
  return events.map((event) => event.type);
}


/** 用无头浏览器加载真实页面并 dump DOM（验证 React 实际渲染结果）。 */
function dumpDomWithHeadlessBrowser(browserPath, hash = "") {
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
        "--virtual-time-budget=9000",
        "--dump-dom",
        `${VITE_URL}/${hash}`,
      ],
      { encoding: "utf8", timeout: 120000, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
    );
    return { dom: result.stdout ?? "", error: result.error ?? null, stderr: result.stderr ?? "" };
  } finally {
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* Edge 偶尔短暂占用 profile 目录，忽略 */
    }
  }
}

function countType(events, type) {
  return events.filter((event) => event.type === type).length;
}

async function waitForSessionIdle(client, sessionId, afterSeq, timeoutMs = 15000) {
  const event = await client.waitForEvent(
    (e) => e.session_id === sessionId && e.type === "session.updated" && e.seq > afterSeq && e.data.session.status !== "running",
    `session.updated(idle) for ${sessionId} after seq ${afterSeq}`,
    timeoutMs,
  );
  return event;
}

async function main() {
  const homeExistedBefore = fs.existsSync(HOME_NEXUSCORE);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexuscore-smoke-"));
  console.log(`数据目录（临时）：${dataDir}`);
  console.log(`~/.nexuscore 运行前是否存在：${homeExistedBefore}`);

  let backend = null;
  let vite = null;
  let wsClient = null;
  let port = null;

  try {
    if (!fs.existsSync(SERVER_ENTRY)) {
      throw new Error(`找不到后端构建产物：${SERVER_ENTRY}（先构建 apps/server）`);
    }
    if (!(await isPortFree(VITE_PORT))) {
      throw new Error("Vite 端口已被占用，无法启动 Vite dev（strictPort；可用 NEXUSCORE_VITE_PORT 换一个）");
    }
    port = await findFreePort(START_PORT);
    console.log(`后端端口（非默认，用于验证代理动态读取 server.json）：${port}`);

    backend = startBackend(dataDir, port);
    const runtime1 = await waitForBackend(port, dataDir);
    console.log(`后端已启动 pid=${backend.child.pid}，runtime.port=${runtime1.port}`);

    vite = startVite(dataDir);
    console.log(`Vite dev 启动中 pid=${vite.child.pid} …`);

    section("1. 静态资源与代理鉴权");
    const html = await waitForVite();
    check("GET / 返回 200 HTML（含 #root 与 title）", html.includes('<div id="root"></div>') && html.includes("NexusCore · 枢核工作台") && html.includes('src="/src/main.tsx"'));
    const mainTsx = await fetch(`${VITE_URL}/src/main.tsx`);
    const mainBody = await mainTsx.text();
    check("GET /src/main.tsx 经 Vite 转换成功", mainTsx.status === 200 && mainBody.includes("createRoot") && mainBody.includes("/src/App.tsx"), `HTTP ${mainTsx.status}，${mainBody.length} 字节`);

    const health = await call("GET", "/api/v1/health");
    check("经代理 GET /api/v1/health（无鉴权头）→ 200 且 status=ok", health.status === 200 && health.json?.status === "ok", `HTTP ${health.status} ${JSON.stringify(health.json)}`);

    const emptySessions = await call("GET", "/api/v1/sessions");
    check("经代理 GET /api/v1/sessions（无鉴权头）→ 200 空列表", emptySessions.status === 200 && Array.isArray(emptySessions.json?.sessions) && emptySessions.json.sessions.length === 0, `HTTP ${emptySessions.status} ${JSON.stringify(emptySessions.json)}`);

    section("2. WebSocket 经 Vite 代理握手（浏览器侧不带 token）");
    wsClient = openWs(`${WS_URL}/ws?after_seq=0`);
    const ready0 = await wsClient.waitForReady();
    check("WS /ws?after_seq=0 收到 ready", ready0.type === "ready" && typeof ready0.head_seq === "number", JSON.stringify(ready0));
    wsClient.ws.send(JSON.stringify({ type: "ping" }));
    const pong = await wsClient.waitUntil((s) => s.messages.find((m) => m.type === "pong") ?? null, 5000, "pong");
    check("WS ping → pong 经由代理往返正常", pong.type === "pong");

    // 直连后端且不带 token 应被拒绝（说明握手校验确实生效，token 只由代理注入）
    const rawWs = openWs(`ws://127.0.0.1:${port}/ws?after_seq=0`);
    let rawRejected = false;
    try {
      await rawWs.waitUntil((s) => (s.closed || s.errored ? { ok: true } : null), 5000, "直连无 token 被拒绝");
      rawRejected = !rawWs.messages.some((m) => m.type === "ready");
    } catch {
      rawRejected = false;
    }
    check("直连后端 WS（不带 token）被拒绝，未收到 ready", rawRejected);

    section("3. 经代理创建 mock 会话 + 配置 + 首轮（正常含工具）");
    const created = await call("POST", "/api/v1/sessions", { harness: "mock", title: "冒烟测试会话" });
    const session = created.json?.session;
    check("POST /api/v1/sessions → 201 草稿会话", created.status === 201 && session?.status === "draft" && session?.harness === "mock" && session?.harness_locked === false && session?.model === "mock-fast", `id=${session?.id}`);
    const sid = session.id;

    const patched = await call("PATCH", `/api/v1/sessions/${sid}`, {
      effort: "high",
      permission_mode: "plan",
      workspace_path: "C:\\tmp\\nexuscore-smoke",
    });
    check("PATCH 草稿设置（effort/permission_mode/workspace_path）→ 200", patched.status === 200 && patched.json?.session?.effort === "high" && patched.json?.session?.permission_mode === "plan" && patched.json?.session?.workspace_path === "C:\\tmp\\nexuscore-smoke");
    const renamed = await call("PATCH", `/api/v1/sessions/${sid}`, { title: "冒烟 · 重命名" });
    check("PATCH 重命名标题 → 200", renamed.status === 200 && renamed.json?.session?.title === "冒烟 · 重命名");

    const seqBeforeTurn1 = Math.max(0, ...wsClient.events().map((e) => e.seq));
    const msg1 = await call("POST", `/api/v1/sessions/${sid}/messages`, { text: "请回显这段文字" });
    // BUG-A3-4：发送不锁，202 快照是 running + 未锁定；拿到原生 ID / 轮次成功才锁，下面 idle 那条验锁定。
    check("POST messages（首轮）→ 202 {turn_id, user_item_id, session}，发送那一刻还没锁定", msg1.status === 202 && typeof msg1.json?.turn_id === "string" && msg1.json?.user_item_id === `${msg1.json?.turn_id}:user:0` && msg1.json?.session?.status === "running" && msg1.json?.session?.harness_locked === false);
    const turn1 = msg1.json.turn_id;
    const completed1 = await wsClient.waitForEvent((e) => e.session_id === sid && e.type === "turn.completed" && e.data.turn_id === turn1, "turn1 completed");
    check("WS 收到 turn.completed(succeeded)", completed1.data.status === "succeeded" && completed1.data.error === null);
    const idle1 = await waitForSessionIdle(wsClient, sid, completed1.seq);
    check("WS 收到 session.updated(idle, harness_locked=true)", idle1.data.session.status === "idle" && idle1.data.session.harness_locked === true && idle1.data.session.last_seq >= completed1.seq - 1);
    const turn1Events = wsClient.events().filter((e) => e.seq > seqBeforeTurn1 && e.session_id === sid);
    const t1 = typesOf(turn1Events);
    check(
      "首轮事件流完整：user.message → turn.started → harness.session → reasoning/text 增量 → tool_call → tool_result → usage → turn.completed → session.updated",
      t1[0] === "user.message" &&
        t1[1] === "turn.started" &&
        t1.includes("harness.session") &&
        countType(turn1Events, "item.reasoning.delta") >= 2 &&
        countType(turn1Events, "item.text.delta") >= 2 &&
        countType(turn1Events, "item.tool_call") === 1 &&
        countType(turn1Events, "item.tool_result") === 1 &&
        countType(turn1Events, "usage") === 1 &&
        t1.indexOf("turn.completed") > t1.indexOf("usage") &&
        t1[t1.length - 1] === "session.updated",
      t1.join(" → "),
    );
    const toolCall = turn1Events.find((e) => e.type === "item.tool_call");
    const toolResult = turn1Events.find((e) => e.type === "item.tool_result");
    check(
      "tool_call 与 tool_result 通过 call_id 配对，mock_echo 返回 ok",
      toolCall?.data.call_id === toolResult?.data.call_id && toolCall?.data.tool === "mock_echo" && toolResult?.data.status === "ok" && toolResult?.data.output?.echoed === "请回显这段文字",
    );
    const usageEvent = turn1Events.find((e) => e.type === "usage");
    check(
      // A1 后 mock 的用量来源必须是 simulated——模拟数字不许冒充供应商回的。
      "usage 事件字段齐全，用量来源老实标 simulated",
      usageEvent?.data.usage.input_tokens > 0 && usageEvent?.data.usage.output_tokens > 0 && usageEvent?.data.usage.source === "simulated" && usageEvent?.data.usage.final === true,
      JSON.stringify(usageEvent?.data.usage),
    );

    section("4. 锁定后换 harness → 409 错误信封；[notool] / [fail] / [slow]+cancel 三轮");
    const lockedPatch = await call("PATCH", `/api/v1/sessions/${sid}`, { harness: "other" });
    check(
      "已锁定后 PATCH harness → 409 NXC-SESSION-HARNESS_LOCKED 错误信封",
      lockedPatch.status === 409 && lockedPatch.json?.error?.code === "NXC-SESSION-HARNESS_LOCKED" && typeof lockedPatch.json?.error?.message === "string" && lockedPatch.json?.error?.hint?.length > 0,
      `HTTP ${lockedPatch.status} ${JSON.stringify(lockedPatch.json?.error)}`,
    );

    const seqBeforeTurn2 = Math.max(0, ...wsClient.events().map((e) => e.seq));
    const msg2 = await call("POST", `/api/v1/sessions/${sid}/messages`, { text: "不要工具 [notool]" });
    const turn2 = msg2.json.turn_id;
    const completed2 = await wsClient.waitForEvent((e) => e.session_id === sid && e.type === "turn.completed" && e.data.turn_id === turn2, "turn2 completed");
    const turn2Events = wsClient.events().filter((e) => e.seq > seqBeforeTurn2 && e.session_id === sid);
    check(
      "[notool] 轮：succeeded 且没有 tool_call / tool_result",
      completed2.data.status === "succeeded" && countType(turn2Events, "item.tool_call") === 0 && countType(turn2Events, "item.tool_result") === 0 && countType(turn2Events, "item.text.delta") >= 2,
      typesOf(turn2Events).join(" → "),
    );

    const msg3 = await call("POST", `/api/v1/sessions/${sid}/messages`, { text: "请失败 [fail]" });
    const turn3 = msg3.json.turn_id;
    const completed3 = await wsClient.waitForEvent((e) => e.session_id === sid && e.type === "turn.completed" && e.data.turn_id === turn3, "turn3 completed");
    const idle3 = await waitForSessionIdle(wsClient, sid, completed3.seq);
    check(
      "[fail] 轮：turn.completed(failed) 带 NXC-HARNESS-EXEC_FAILED + message/hint；会话回到 error",
      completed3.data.status === "failed" && completed3.data.error?.code === "NXC-HARNESS-EXEC_FAILED" && completed3.data.error?.message?.length > 0 && typeof completed3.data.error?.hint === "string" && idle3.data.session.status === "error",
      JSON.stringify(completed3.data.error),
    );

    const seqBeforeTurn4 = Math.max(0, ...wsClient.events().map((e) => e.seq));
    const msg4 = await call("POST", `/api/v1/sessions/${sid}/messages`, { text: "慢一点 [slow]" });
    const turn4 = msg4.json.turn_id;
    const started4 = await wsClient.waitForEvent((e) => e.session_id === sid && e.type === "turn.started" && e.data.turn_id === turn4, "turn4 started");
    await wsClient.waitForEvent((e) => e.session_id === sid && e.type === "item.text.delta" && e.turn_id === turn4, "turn4 delta");
    const cancelRes = await call("POST", `/api/v1/sessions/${sid}/cancel`, {});
    check("POST cancel → 202 {turn_id}", cancelRes.status === 202 && cancelRes.json?.turn_id === turn4);
    const completed4 = await wsClient.waitForEvent((e) => e.session_id === sid && e.type === "turn.completed" && e.data.turn_id === turn4, "turn4 completed");
    const idle4 = await waitForSessionIdle(wsClient, sid, completed4.seq);
    check(
      "[slow]+cancel 轮：turn.completed(cancelled) 且会话回 idle",
      started4.seq > seqBeforeTurn4 && completed4.data.status === "cancelled" && completed4.data.error === null && idle4.data.session.status === "idle" && wsClient.events().filter((e) => e.seq > seqBeforeTurn4 && e.session_id === sid && e.type === "item.text.delta").length >= 1,
    );

    const listRes = await call("GET", "/api/v1/sessions");
    check("GET /sessions 返回 1 个会话且 last_seq 与事件齐平", listRes.status === 200 && listRes.json.sessions.length === 1 && listRes.json.sessions[0].id === sid && listRes.json.sessions[0].last_seq >= completed4.seq);
    const lastSeqBeforeRestart = Math.max(...wsClient.events().map((e) => e.seq), listRes.json.sessions[0].last_seq);

    section("5. 真实浏览器（无头 Edge/Chrome）渲染校验");
    const browserPath = findBrowser();
    if (browserPath === null) {
      // 本地没浏览器可以跳，CI 不行：runner 预装 Chrome，找不到说明
      // findBrowser 或环境坏了。第一阶段浏览器校验一直 SKIP，才让过期
      // 断言和离线真 bug 一起躲到第一次 CI 真跑。
      if (process.env["CI"]) check("CI 上必须真跑浏览器校验（没找到 Edge / Chrome）", false);
      else console.log("  [SKIP] 未找到 Edge / Chrome，可执行文件；跳过无头浏览器渲染校验");
    } else {
      console.log(`  使用浏览器：${browserPath}`);
      // D12：冷启动第一屏是工作台总览。先验它，再深链去会话验时间线，
      // 最后八个页签逐个深链打开——页签渲染出自己的面板、没有面板崩溃条。
      const deskDump = dumpDomWithHeadlessBrowser(browserPath);
      const deskDom = deskDump.dom;
      saveDomDump("smoke-desk.html", deskDom);
      // de59941 将执行器健康副文案改为「安装与验证分开显示。展开状态可查看原因。」
      // （绿点诚实逻辑仍在 Overview.tsx / desk.test.tsx）；154d616 接入 desktop.presenceOverlay()
      // 后关窗警告改为「关闭窗口…」（三分支均含「关闭窗口」）。
      const deskCheck = domCheck(deskDom, {
        includes: ['data-testid="desk-workspace"', 'data-desk-panel="overview"',
          "现在在跑", "等你处理", "过去 24 小时消耗", "下一次唤醒", "执行器健康",
          "安装与验证分开显示。展开状态可查看原因。", "关闭窗口", 'data-desk="inbox"', 'data-desk="audit"'],
        excludes: ["这一块崩了", "读取失败"],
      });
      check("冷启动第一屏是工作台总览（在跑/花了/等批/健康，关窗警告在）", deskCheck.ok, deskCheck.detail);
      // A21：全新数据目录会弹向导，四步都在（后两步是供应商/默认实例和首个会话）。
      // mock 只证明接线，向导末步真会话归线四剧本，这里不点创建。
      const wizardCheck = domCheck(deskDom, {
        includes: ['data-testid="m5-onboarding"', 'data-testid="wizard-tab-3"', 'data-testid="wizard-tab-4"',
          "供应商与默认实例", "第一个会话"],
      });
      check("上手向导四步齐全", wizardCheck.ok, wizardCheck.detail);
      for (const tab of ["inbox", "running", "wakes", "budget", "extensions", "dispatch", "audit"]) {
        const tabDom = dumpDomWithHeadlessBrowser(browserPath, `#desk/${tab}`).dom;
        saveDomDump(`smoke-desk-${tab}.html`, tabDom);
        const tabCheck = domCheck(tabDom, {
          includes: [`data-desk-panel="${tab}"`, 'data-testid="desk-workspace"'],
          excludes: ["这一块崩了", "读取失败"],
        });
        check(`工作台页签 ${tab} 真渲染（数据来自真后端，没崩没断线）`, tabCheck.ok, tabCheck.detail);
        if (tab === "running") {
          const stops = (tabDom.match(/data-testid="emergency-stop"/g) ?? []).length;
          check("紧急停止在页面上只有一个开关", stops === 1, `找到 ${stops} 个`);
        }
      }
      const dump = dumpDomWithHeadlessBrowser(browserPath, "#sessions");
      const dom = dump.dom;
      saveDomDump("smoke-online.html", dom);
      check("无头浏览器成功加载页面并输出 DOM", dom.length > 5000 && dom.includes("app-shell"), `DOM ${dom.length} 字符${dump.error ? `，error=${String(dump.error)}` : ""}`);
      check("侧栏渲染：品牌名 + 会话列表项（标题 / harness 徽标 / 模型）", dom.includes("枢核工作台") && dom.includes("冒烟 · 重命名") && dom.includes("harness-badge tone-amber") && dom.includes("mock-fast"));
      // A1 之后 mock 退出正式列表、未验证不许写就绪，旧断言「模拟执行器 (Mock) + 就绪」
      // 验的正是被拆掉的假象。现在拿同一时刻的 API 真值对账侧栏（见 harnessPanelCheck），
      // 不写死这台机器装没装谁。mock 本身只该出现在它自己的会话里，带运行警告。
      const harnessList = await call("GET", "/api/v1/harnesses");
      const panel = harnessPanelCheck(dom, harnessList.json?.harnesses);
      check("侧栏执行器列表对 API 真值：正式列表不含模拟执行器、未真测不写就绪", panel.ok, panel.detail);
      const mockWarning = domCheck(dom, {
        includes: ['data-testid="composer-run-warning"', "模拟执行器：不调用任何真实模型", 'aria-label="执行器：模拟执行器 (Mock)"'],
      });
      check("已锁定的 mock 会话仍认得自己的执行器，且输入框上方挂模拟警告", mockWarning.ok, mockWarning.detail);
      check("草稿锁定后顶栏：锁图标提示「已建立原生上下文，执行器已锁定」+ 状态徽章", dom.includes("已建立原生上下文，执行器已锁定") && dom.includes("status-badge"));
      check("时间线渲染四轮用户消息 + 助手 Markdown 文本", dom.includes("请回显这段文字") && dom.includes("收到：请回显这段文字。") && dom.includes("模拟执行完成。") && dom.includes("慢一点 [slow]"));
      check("工具卡片渲染：mock_echo + 成功徽标", dom.includes("mock_echo") && dom.includes("tool-status-ok") && dom.includes("成功"));
      check("思考过程默认折叠渲染（只渲染标题按钮，不展开推理正文）", dom.includes("思考过程") && dom.includes("reasoning-toggle") && dom.includes("字") && !dom.includes("先看用户要什么"));
      check("用量行渲染（mock 数值老实标模拟数字）", dom.includes("输入 7 · 输出 19 · 缓存读 0 · 缓存写 0 · 总计 26 · 来源 模拟数字"));
      check("失败错误卡片渲染（message / hint / code）", dom.includes("本轮执行失败") && dom.includes("模拟执行失败（按指令触发）") && dom.includes("可重试或更换执行器") && dom.includes("NXC-HARNESS-EXEC_FAILED"));
      check("取消状态条渲染 + 输入区 mock 指令 chips", dom.includes("本轮已取消") && dom.includes("[slow]") && dom.includes("[fail]") && dom.includes("[notool]") && dom.includes("composer-btn-send"));
      check(
        "未出现离线/启动中兜底页（说明初始化、按会话历史加载与 WS 实时更新均已完成）",
        dom.includes("本地服务 · 已连接") &&
          !dom.includes("请确认 NexusCore 后端已启动。界面每 2 秒自动重试") &&
          !dom.includes("正在读取会话与执行器状态") &&
          !dom.includes("与本地服务的连接已断开"),
      );
    }

    section("6. 后端停止：代理 502 错误信封 + WS 拒绝；重启（新 token）后代理自动恢复");
    const token1 = runtime1.token;
    killTree(backend.child);
    backend = null;
    await sleep(600);

    const healthDown = await call("GET", "/api/v1/health");
    check(
      "后端停止后经代理 GET /api/v1/health → 502 + JSON 错误信封（未连接到本地服务）",
      healthDown.status === 502 && healthDown.json?.error?.code === "NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE" && healthDown.json?.error?.message === "未连接到本地服务",
      `HTTP ${healthDown.status} ${JSON.stringify(healthDown.json?.error)}`,
    );

    const wsDown = openWs(`${WS_URL}/ws?after_seq=${lastSeqBeforeRestart}`);
    let wsDownRejected = false;
    try {
      await wsDown.waitUntil((s) => (s.closed || s.errored ? { ok: true } : null), 5000, "后端停止时 WS 被拒绝");
      wsDownRejected = !wsDown.messages.some((m) => m.type === "ready");
    } catch {
      wsDownRejected = false;
    }
    check("后端停止时经代理 WS 升级失败（无 ready），客户端可走退避重连", wsDownRejected);

    backend = startBackend(dataDir, port);
    const runtime2 = await waitForBackend(port, dataDir);
    check("后端重启成功并生成新 token（server.json 已更新）", runtime2.token !== token1 && runtime2.port === port);

    const healthUp = await call("GET", "/api/v1/health");
    check("重启后经代理 GET /api/v1/health（代理按请求重读新 token）→ 200", healthUp.status === 200 && healthUp.json?.status === "ok");

    wsClient.close();
    wsClient = openWs(`${WS_URL}/ws?after_seq=${lastSeqBeforeRestart}`);
    const ready2 = await wsClient.waitForReady();
    check("重连 WS /ws?after_seq=<lastSeq> 立即收到 ready", ready2.type === "ready" && ready2.head_seq >= lastSeqBeforeRestart, JSON.stringify(ready2));

    const created2 = await call("POST", "/api/v1/sessions", { harness: "mock", title: "重连后会话" });
    check("重启后经代理 POST /sessions → 201", created2.status === 201 && created2.json?.session?.id !== sid);
    const replayed = await wsClient.waitForEvent((e) => e.session_id === created2.json.session.id && e.type === "session.updated", "重连后新会话事件");
    check("重连后的 WS 实时收到新会话的 session.updated 事件", replayed.data.session.title === "重连后会话" && replayed.seq > lastSeqBeforeRestart);

    // 用 after_seq=0 新开连接，验证代理 WS 的历史重放（补事件）
    const replayClient = openWs(`${WS_URL}/ws?after_seq=0`);
    const replayReady = await replayClient.waitForReady();
    const replayedEvents = replayClient.events();
    check(
      "新 WS 以 after_seq=0 连接：重放历史事件后再发 ready",
      replayReady.head_seq >= replayed.seq && replayedEvents.length >= 20 && replayedEvents.some((e) => e.session_id === sid && e.type === "turn.completed") && replayedEvents.every((e, index) => index === 0 || e.seq > replayedEvents[index - 1].seq),
      `重放 ${replayedEvents.length} 条，head_seq=${replayReady.head_seq}`,
    );
    replayClient.close();
  } finally {
    if (wsClient) wsClient.close();
    if (vite) killTree(vite.child);
    if (backend) killTree(backend.child);
    await sleep(500);
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* 忽略临时目录清理失败 */
    }
  }

  section("7. 环境清理检查");
  await sleep(300);
  const homeExistsAfter = fs.existsSync(HOME_NEXUSCORE);
  check("未创建 ~/.nexuscore（与运行前状态一致）", homeExistsAfter === homeExistedBefore, `before=${homeExistedBefore} after=${homeExistsAfter}`);
  const vitePortIsFree = await isPortFree(VITE_PORT);
  check("后台 Vite 进程已清理（Vite 端口已释放）", vitePortIsFree);
  let portFree = false;
  for (let i = 0; i < 20 && !portFree; i += 1) {
    portFree = port !== null ? await isPortFree(port) : true;
    if (!portFree) await sleep(150);
  }
  check("后台后端进程已清理（端口已释放）", portFree, `port=${port}`);

  console.log(`\n===== 冒烟结果：通过 ${passed} 项，失败 ${failures.length} 项 =====`);
  if (failures.length > 0) {
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("\n冒烟脚本异常终止：", error);
  process.exitCode = 1;
});
