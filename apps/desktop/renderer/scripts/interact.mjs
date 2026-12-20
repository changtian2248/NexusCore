#!/usr/bin/env node
/**
 * NexusCore 渲染进程真实浏览器交互自动化测试（零新依赖）。
 *
 * 用法（仓库根目录）：
 *   node apps/desktop/renderer/scripts/interact.mjs
 *
 * 技术路线：
 *  - 临时数据目录 + 现有 apps/server/dist/main.js（非默认端口）+ Vite dev（5173）+ 无头 Edge/Chrome；
 *  - 通过 Chrome DevTools Protocol（Node 26 内置 fetch + 全局 WebSocket）驱动真实页面：
 *    Runtime.evaluate / Input.insertText / Input.dispatchKeyEvent / Page.navigate / Page.reload；
 *  - 绝不写 ~/.nexuscore；绝不向 cc-haha 会话发送消息（cc-haha 仅做草稿选择/切换验证，发送只用 mock）。
 *
 * 覆盖：
 *  1) 页面加载、侧栏、执行器状态条（mock + cc-haha）、执行器详情面板（含刷新 / Esc 关闭）；
 *  2) 新建会话（mock）→ 草稿会话；
 *  3) 发送消息 → 助手文本 / 工具卡片 / 用量行；[slow] + 停止 → cancelled 状态条；运行中控件禁用；
 *  4) 顶栏重命名 → 侧栏同步；
 *  5) effort / 权限模式 / 自定义模型选择 → 会话快照与 turn.started 确认生效；
 *  6) 草稿态切换 harness：mock → cc-haha（只切草稿、不发送）→ 切回 mock 后发送仍用 mock；
 *  7) 主题切换并在刷新后保持；Toast 可关闭；mock 指令 chips 可插入输入框；
 *  8) 停后端 → 断线 / 离线提示 → Toast 关闭 → 重启后端自动恢复；
 *  9) 若当前存在支持 slots/profiles 的可用执行器，则额外验证槽位 / Profile 的创建与 PATCH。
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const SERVER_ENTRY = path.join(ROOT, "apps", "server", "dist", "main.js");
const VITE_URL = "http://localhost:5173";
const HOME_NEXUSCORE = path.join(os.homedir(), ".nexuscore");
const START_BACKEND_PORT = Number(process.env["NEXUSCORE_INTERACT_BACKEND_PORT"] ?? "43128");
const START_CDP_PORT = Number(process.env["NEXUSCORE_INTERACT_CDP_PORT"] ?? "43220");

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

function info(message) {
  console.log(`  [INFO] ${message}`);
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.pid === undefined) return;
  spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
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
  for (let port = start; port < start + 60; port += 1) {
    if (await isPortFree(port)) return port;
  }
  throw new Error("找不到空闲端口");
}

async function waitPortFree(port, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortFree(port)) return true;
    await sleep(150);
  }
  return false;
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
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`, {
        headers: { Authorization: `Bearer ${runtime.token}` },
      });
      if (res.ok) return runtime;
    } catch {
      /* 等待后端启动 */
    }
    await sleep(150);
  }
  throw new Error("后端启动超时（server.json 未出现或健康检查失败）");
}

function startVite(dataDir) {
  const logs = [];
  const child = spawn("cmd", ["/c", "pnpm", "--filter", "@nexuscore/renderer", "dev"], {
    cwd: ROOT,
    env: { ...process.env, NEXUSCORE_DATA_DIR: dataDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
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

async function apiCall(method, pathname, body) {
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

async function listDescriptors() {
  const res = await apiCall("GET", "/api/v1/harnesses");
  if (res.status !== 200 || !Array.isArray(res.json?.harnesses)) {
    throw new Error(`GET /api/v1/harnesses 失败：HTTP ${res.status} ${res.text.slice(0, 200)}`);
  }
  return res.json.harnesses;
}

async function listSessions() {
  const res = await apiCall("GET", "/api/v1/sessions");
  if (res.status !== 200 || !Array.isArray(res.json?.sessions)) {
    throw new Error(`GET /api/v1/sessions 失败：HTTP ${res.status}`);
  }
  return res.json.sessions;
}

async function findSessionByTitle(title) {
  try {
    const sessions = await listSessions();
    return sessions.find((session) => session.title === title) ?? null;
  } catch {
    return null;
  }
}

async function waitUntilAsync(fn, timeoutMs, label, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let lastValue = null;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      lastValue = value;
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}${lastError ? `；${lastError}` : ""}`);
}

async function waitForSession(title, predicate, label, timeoutMs = 12000) {
  return waitUntilAsync(
    async () => {
      const session = await findSessionByTitle(title);
      return session !== null && predicate(session) ? session : null;
    },
    timeoutMs,
    label,
  );
}

async function listSessionEvents(sessionId) {
  const res = await apiCall(
    "GET",
    `/api/v1/events?session_id=${encodeURIComponent(sessionId)}&after_seq=0&limit=1000`,
  );
  if (res.status !== 200 || !Array.isArray(res.json?.events)) {
    throw new Error(`GET /api/v1/events 失败：HTTP ${res.status}`);
  }
  return res.json.events;
}

async function waitForSessionEvent(sessionId, predicate, label, timeoutMs = 12000) {
  return waitUntilAsync(
    async () => {
      const events = await listSessionEvents(sessionId);
      return events.find(predicate) ?? null;
    },
    timeoutMs,
    label,
  );
}

function findBrowser() {
  const override = process.env["NEXUSCORE_INTERACT_BROWSER"] ?? process.env["NEXUSCORE_SMOKE_BROWSER"];
  const candidates = [
    override,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env["LOCALAPPDATA"] ?? "", "Google", "Chrome", "Application", "chrome.exe"),
  ].filter((item) => typeof item === "string" && item.length > 0);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function startBrowser(browserPath, profileDir, cdpPort) {
  return spawn(
    browserPath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-sync",
      "--hide-scrollbars",
      "--window-size=1440,960",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profileDir}`,
      "--remote-allow-origins=*",
      "about:blank",
    ],
    { stdio: "ignore", windowsHide: true },
  );
}

async function waitForCdpTarget(cdpPort, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find(
          (target) => target.type === "page" && typeof target.webSocketDebuggerUrl === "string",
        );
        if (page) return page.webSocketDebuggerUrl;
        lastError = `未找到 page target（共 ${targets.length} 个）`;
      } else {
        lastError = `HTTP ${res.status}`;
      }
    } catch (error) {
      lastError = String(error);
    }
    await sleep(200);
  }
  throw new Error(`等待浏览器 CDP 端点超时：${lastError}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
  }

  async connect(timeoutMs = 15000) {
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(() => finish(reject, new Error("CDP WebSocket 连接超时")), timeoutMs);
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener("open", () => finish(resolve, undefined));
      ws.addEventListener("error", () => finish(reject, new Error("CDP WebSocket 连接失败")));
      ws.addEventListener("message", (event) => this.handleMessage(event));
      ws.addEventListener("close", () => {
        this.closed = true;
        for (const entry of this.pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(new Error("CDP 连接已关闭"));
        }
        this.pending.clear();
      });
    });
  }

  handleMessage(event) {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (typeof message.id !== "number") return;
    const entry = this.pending.get(message.id);
    if (entry === undefined) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(
        new Error(`CDP ${entry.method} 错误：${message.error.message ?? JSON.stringify(message.error)}`),
      );
    } else {
      entry.resolve(message.result ?? {});
    }
  }

  send(method, params = {}, timeoutMs = 20000) {
    if (this.closed || this.ws === null) {
      return Promise.reject(new Error("CDP 未连接"));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.closed = true;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}

/** 页面交互封装：全部通过 CDP 在真实渲染进程里执行。 */
function createPage(cdp) {
  async function evaluate(expression) {
    const result = await cdp.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      const description =
        result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text ??
        "unknown error";
      throw new Error(`页面求值异常：${description}`);
    }
    return result.result?.value;
  }

  async function waitFor(expression, label, timeoutMs = 15000, intervalMs = 120) {
    const deadline = Date.now() + timeoutMs;
    let lastError = "";
    while (Date.now() < deadline) {
      try {
        const value = await evaluate(expression);
        if (value) return value;
      } catch (error) {
        lastError = String(error);
      }
      await sleep(intervalMs);
    }
    throw new Error(`等待超时（${timeoutMs}ms）：${label}${lastError ? `；${lastError}` : ""}`);
  }

  async function click(selector) {
    const result = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return "missing";
      if (el.disabled === true) return "disabled";
      el.scrollIntoView({ block: "center", inline: "nearest" });
      el.click();
      return "ok";
    })()`);
    if (result !== "ok") throw new Error(`点击失败（${result}）：${selector}`);
  }

  async function clickByText(selector, text, options = {}) {
    const exact = options.exact === true;
    const timeoutMs = options.timeoutMs ?? 8000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = await evaluate(`(() => {
        const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
        const target = nodes.find((el) => {
          const t = (el.textContent || "").replace(/\\s+/g, " ").trim();
          return ${exact ? `t === ${JSON.stringify(text)}` : `t.includes(${JSON.stringify(text)})`};
        });
        if (!target) return "missing";
        if (target.disabled === true) return "disabled";
        target.scrollIntoView({ block: "center", inline: "nearest" });
        target.click();
        return "ok";
      })()`);
      if (result === "ok") return;
      if (result === "disabled") throw new Error(`元素被禁用：${selector} 文本「${text}」`);
      await sleep(120);
    }
    throw new Error(`找不到可点击元素：${selector} 文本「${text}」`);
  }

  /** 真实输入：聚焦 + 全选 + CDP Input.insertText；若失败回退原生 setter + input 事件。 */
  async function fillInput(selector, value) {
    const focused = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return "missing";
      if (el.disabled === true) return "disabled";
      el.scrollIntoView({ block: "center", inline: "nearest" });
      el.focus();
      if (typeof el.select === "function") el.select();
      return "ok";
    })()`);
    if (focused !== "ok") throw new Error(`输入失败（${focused}）：${selector}`);

    if (value.length > 0) {
      await cdp.send("Input.insertText", { text: value });
    } else {
      await cdp.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "Delete",
        code: "Delete",
        windowsVirtualKeyCode: 46,
        nativeVirtualKeyCode: 46,
      });
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Delete",
        code: "Delete",
        windowsVirtualKeyCode: 46,
        nativeVirtualKeyCode: 46,
      });
    }

    const actual = await evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.value : null; })()`,
    );
    if (actual !== value) {
      await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(el, ${JSON.stringify(value)});
        else el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
    }
    const finalValue = await evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.value : null; })()`,
    );
    if (finalValue !== value) {
      throw new Error(
        `输入框值未生效：${selector}（期望 ${JSON.stringify(value)}，实际 ${JSON.stringify(finalValue)}）`,
      );
    }
  }

  async function pressKey(key, options = {}) {
    const code = options.code ?? key;
    const vk = options.vk ?? 0;
    await cdp.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
  }

  async function openPicker(ariaPrefix) {
    const label = await evaluate(`(() => {
      const el = Array.from(document.querySelectorAll("button.pill")).find((node) =>
        (node.getAttribute("aria-label") || "").startsWith(${JSON.stringify(ariaPrefix)}),
      );
      if (!el) return null;
      if (el.disabled === true) return "DISABLED:" + (el.getAttribute("aria-label") || "");
      el.scrollIntoView({ block: "center", inline: "nearest" });
      el.click();
      return el.getAttribute("aria-label");
    })()`);
    if (label === null) throw new Error(`找不到选择器触发器：${ariaPrefix}`);
    if (typeof label === "string" && label.startsWith("DISABLED:")) {
      throw new Error(`选择器被禁用：${label}`);
    }
    await waitFor(`document.querySelector(".picker-pop") !== null`, `选择器弹出（${ariaPrefix}）`, 5000);
    return label;
  }

  async function pickerOptionLabels() {
    return evaluate(
      `Array.from(document.querySelectorAll(".picker-pop .picker-option-label")).map((n) => (n.textContent || "").trim())`,
    );
  }

  async function pickOption(label) {
    const clicked = await evaluate(`(() => {
      const opts = Array.from(document.querySelectorAll(".picker-pop .picker-option"));
      const target = opts.find(
        (opt) => (opt.querySelector(".picker-option-label")?.textContent || "").trim() === ${JSON.stringify(label)},
      );
      if (!target) return "missing";
      if (target.disabled === true) return "disabled";
      target.scrollIntoView({ block: "center", inline: "nearest" });
      target.click();
      return "ok";
    })()`);
    if (clicked === "disabled") throw new Error(`选项被禁用：${label}`);
    if (clicked !== "ok") {
      const labels = await pickerOptionLabels();
      throw new Error(`找不到选项「${label}」，当前选项：${JSON.stringify(labels)}`);
    }
    await waitFor(`document.querySelector(".picker-pop") === null`, `选择器关闭（${label}）`, 5000);
  }

  async function closePicker() {
    const clicked = await evaluate(`(() => {
      const trigger = document.querySelector('button.pill[aria-expanded="true"]');
      if (!trigger) return false;
      trigger.click();
      return true;
    })()`);
    if (clicked) {
      await waitFor(`document.querySelector(".picker-pop") === null`, "选择器关闭", 5000);
    }
  }

  async function bodyText() {
    return evaluate(`document.body.innerText`);
  }

  async function selectorText(selector) {
    return evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? (el.textContent || "").trim() : null; })()`,
    );
  }

  async function pillLabels() {
    return evaluate(
      `Array.from(document.querySelectorAll(".session-controls button.pill")).map((b) => b.getAttribute("aria-label") || "")`,
    );
  }

  async function waitForText(text, timeoutMs = 15000) {
    await waitFor(
      `document.body.innerText.includes(${JSON.stringify(text)})`,
      `页面出现文案「${text}」`,
      timeoutMs,
    );
  }

  async function reloadAndWait(conditionExpr, label, timeoutMs = 30000) {
    await evaluate(`window.__nxcReloadMarker = ${Date.now()}`);
    await cdp.send("Page.reload", { ignoreCache: true });
    await sleep(450);
    await waitFor(
      `(typeof window.__nxcReloadMarker === "undefined") && (${conditionExpr})`,
      label,
      timeoutMs,
    );
  }

  return {
    evaluate,
    waitFor,
    click,
    clickByText,
    fillInput,
    pressKey,
    openPicker,
    pickerOptionLabels,
    pickOption,
    closePicker,
    bodyText,
    selectorText,
    pillLabels,
    waitForText,
    reloadAndWait,
  };
}

const AVAILABILITY_LABELS = {
  ready: "就绪",
  not_installed: "未安装",
  not_configured: "未配置",
  blocked: "已封禁",
  unsupported: "不兼容",
};

const AUTH_LABELS = {
  configured: "已配置",
  missing: "未配置",
  blocked: "已封禁",
  unknown: "未知",
};

const CAP_KEYS = ["streaming", "resume", "cancel", "models", "slots", "profiles"];

async function main() {
  const homeExistedBefore = fs.existsSync(HOME_NEXUSCORE);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexuscore-interact-"));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexuscore-cdp-profile-"));
  console.log(`数据目录（临时）：${dataDir}`);
  console.log(`浏览器用户目录（临时）：${profileDir}`);
  console.log(`~/.nexuscore 运行前是否存在：${homeExistedBefore}`);

  let backend = null;
  let vite = null;
  let browser = null;
  let cdp = null;
  let backendPort = null;
  let cdpPort = null;

  try {
    if (!fs.existsSync(SERVER_ENTRY)) {
      throw new Error(`找不到后端构建产物：${SERVER_ENTRY}（先构建 apps/server）`);
    }
    const browserPath = findBrowser();
    if (browserPath === null) {
      throw new Error("未找到 Edge / Chrome 可执行文件，无法运行真实浏览器交互测试");
    }
    if (!(await isPortFree(5173))) {
      throw new Error("端口 5173 已被占用，无法启动 Vite dev（strictPort）");
    }
    backendPort = await findFreePort(START_BACKEND_PORT);
    cdpPort = await findFreePort(START_CDP_PORT);
    console.log(`后端端口：${backendPort}；浏览器 CDP 端口：${cdpPort}`);
    console.log(`使用浏览器：${browserPath}`);

    backend = startBackend(dataDir, backendPort);
    await waitForBackend(backendPort, dataDir);
    vite = startVite(dataDir);
    await waitForVite();

    const descriptors = await listDescriptors();
    const mockDesc = descriptors.find((item) => item.id === "mock");
    const ccDesc = descriptors.find((item) => item.id === "cc-haha");
    if (mockDesc === undefined) {
      throw new Error("后端未注册 mock 执行器");
    }

    section("0. 启动无头浏览器并通过 CDP 导航到真实页面");
    browser = startBrowser(browserPath, profileDir, cdpPort);
    const wsUrl = await waitForCdpTarget(cdpPort);
    cdp = new CdpClient(wsUrl);
    await cdp.connect();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    const page = createPage(cdp);
    await cdp.send("Page.navigate", { url: `${VITE_URL}/` });
    await page.waitFor(
      `document.querySelector(".app-shell") !== null && document.body.innerText.includes("本地服务 · 已连接")`,
      "应用加载并连接本地服务",
      30000,
    );
    check("真实浏览器加载页面并完成初始化（app-shell + 本地服务已连接）", true);

    // ------------------------------------------------------------------
    section("1. 界面加载：侧栏、执行器状态条、执行器详情面板");
    // ------------------------------------------------------------------
    const brandOk = await page.evaluate(
      `document.querySelector(".sidebar .brand")?.innerText.includes("枢核工作台") === true`,
    );
    check("侧栏渲染品牌（枢核工作台）", brandOk === true);

    const rowInfo = await page.evaluate(
      `Array.from(document.querySelectorAll(".harness-row")).map((li) => ({
        title: li.querySelector(".harness-name")?.getAttribute("title") || li.querySelector(".harness-name")?.textContent || "",
        state: (li.querySelector(".harness-state")?.textContent || "").trim(),
      }))`,
    );
    check(
      "执行器状态条含 mock 与 cc-haha 两条",
      rowInfo.length >= 2 &&
        rowInfo.some((row) => row.title.includes("mock")) &&
        rowInfo.some((row) => row.title.includes("cc-haha")),
      rowInfo.map((row) => `${row.title}[${row.state}]`).join(" | "),
    );
    check(
      "执行器状态条显示中文可用性标签（就绪）",
      rowInfo.some((row) => row.state === "就绪"),
      rowInfo.map((row) => row.state).join(", "),
    );

    await page.click('[data-testid="harness-details-open"]');
    await page.waitFor(
      `document.querySelector('[data-testid="harness-detail-panel"]') !== null`,
      "执行器详情面板打开",
      5000,
    );
    const panelInfo = await page.evaluate(`(() => {
      const panel = document.querySelector('[data-testid="harness-detail-panel"]');
      return {
        text: panel.innerText,
        states: Array.from(panel.querySelectorAll(".harness-card-head .harness-state")).map((n) => (n.textContent || "").trim()),
        cards: Array.from(panel.querySelectorAll(".harness-card")).map((card) => ({
          id: card.getAttribute("data-harness-id"),
          text: card.innerText,
          state: (card.querySelector(".harness-card-head .harness-state")?.textContent || "").trim(),
          tags: Array.from(card.querySelectorAll(".cap-tag")).map((n) => ({
            cap: n.getAttribute("data-cap"),
            on: n.getAttribute("data-on"),
          })),
          chips: Array.from(card.querySelectorAll(".detail-chip")).map((n) => (n.textContent || "").trim()),
          modelRows: card.querySelectorAll(".detail-model-row").length,
        })),
      };
    })()`);
    const cardsById = new Map(panelInfo.cards.map((card) => [card.id, card]));
    check(
      "详情面板逐个展示 harness：名称 + id + 可用性徽章",
      panelInfo.cards.length === descriptors.length &&
        panelInfo.states.length === descriptors.length &&
        descriptors.every((item) => {
          const card = cardsById.get(item.id);
          return (
            card !== undefined &&
            card.text.includes(item.name) &&
            card.text.includes(item.id) &&
            card.state === AVAILABILITY_LABELS[item.availability]
          );
        }),
      `cards=${panelInfo.cards.length}/${descriptors.length}`,
    );
    check(
      "详情展示 auth_state / installed / description 与 unavailable_reason（若有）",
      descriptors.every((item) => {
        const card = cardsById.get(item.id);
        if (card === undefined) return false;
        return (
          card.text.includes(AUTH_LABELS[item.auth_state]) &&
          card.text.includes(item.installed ? "已安装" : "未安装") &&
          card.text.includes(item.description) &&
          (item.unavailable_reason === null || card.text.includes(item.unavailable_reason))
        );
      }),
    );
    check(
      "版本展示：null 显示「未探测（规范禁跑 --version）」，有版本原样展示",
      descriptors.every((item) => {
        const card = cardsById.get(item.id);
        if (card === undefined) return false;
        return item.version === null
          ? card.text.includes("未探测（规范禁跑 --version）")
          : card.text.includes(item.version);
      }),
    );
    check(
      "能力标签六项齐全（streaming/resume/cancel/models/slots/profiles）且与 descriptor 一致",
      descriptors.every((item) => {
        const card = cardsById.get(item.id);
        if (card === undefined || card.tags.length !== CAP_KEYS.length) return false;
        return CAP_KEYS.every((key) => {
          const tag = card.tags.find((entry) => entry.cap === key);
          return tag !== undefined && tag.on === String(item.capabilities[key]);
        });
      }),
    );
    check(
      "详情展示 efforts / permission_modes 列表（空列表显示不支持说明）",
      descriptors.every((item) => {
        const card = cardsById.get(item.id);
        if (card === undefined) return false;
        const expected = [...item.capabilities.efforts, ...item.capabilities.permission_modes];
        if (expected.length === 0) return card.chips.length === 0 && card.text.includes("不支持（无可用值）");
        return expected.every((value) => card.chips.includes(value));
      }),
    );
    check(
      "详情展示 models 列表（label + id + 默认标记）",
      descriptors.every((item) => {
        const card = cardsById.get(item.id);
        if (card === undefined) return false;
        if (item.models.length === 0) return card.modelRows === 0 && card.text.includes("未提供模型");
        return (
          card.modelRows === item.models.length &&
          item.models.every(
            (model) =>
              card.text.includes(model.label) &&
              card.text.includes(model.id) &&
              (model.is_default !== true || card.text.includes("默认")),
          )
        );
      }),
    );

    // 刷新按钮
    await page.click('[data-testid="harness-detail-refresh"]');
    await page.waitFor(
      `(() => {
        const btn = document.querySelector('[data-testid="harness-detail-refresh"]');
        return btn !== null && btn.disabled === false && (btn.textContent || "").includes("刷新") && !(btn.textContent || "").includes("正在刷新") &&
          document.querySelectorAll('[data-testid="harness-detail-panel"] .harness-card').length === ${descriptors.length};
      })()`,
      "详情面板刷新完成",
      8000,
    );
    check("详情面板刷新按钮可重新加载执行器列表", true);

    // Esc 关闭（键盘可达）
    await page.pressKey("Escape", { vk: 27 });
    await page.waitFor(
      `document.querySelector('[data-testid="harness-detail-panel"]') === null`,
      "Esc 关闭执行器详情面板",
      5000,
    );
    check("详情面板键盘可达：Esc 可关闭", true);

    // ------------------------------------------------------------------
    section("2. 新建会话（mock）→ 发送消息 → 助手文本 / 工具卡片 / 用量 → [slow]+停止");
    // ------------------------------------------------------------------
    await page.click(".new-session-btn");
    await page.waitFor(
      `document.querySelector('[data-testid="new-session-modal"]') !== null`,
      "新建会话面板打开",
      5000,
    );
    const optionCount = await page.evaluate(
      `document.querySelectorAll('[data-testid="new-session-modal"] .harness-option').length`,
    );
    check("新建会话面板打开并列出全部执行器选项", optionCount === descriptors.length, `${optionCount}/${descriptors.length}`);

    await page.clickByText(".harness-option", mockDesc.name);
    await page.waitFor(
      `document.querySelector(".harness-option[aria-checked='true'] .harness-option-id")?.textContent === "mock"`,
      "选中 mock 执行器",
      5000,
    );
    const formState = await page.evaluate(`(() => ({
      modelDisabled: document.querySelector('[data-testid="new-session-model"]')?.disabled === true,
      effortDisabled: document.querySelector('[data-testid="new-session-effort"]')?.disabled === true,
      permissionDisabled: document.querySelector('[data-testid="new-session-permission"]')?.disabled === true,
      slotShown: document.querySelector('[data-testid="new-session-slot"]') !== null,
      profileShown: document.querySelector('[data-testid="new-session-profile"]') !== null,
    }))()`);
    check(
      "新建面板按 mock 能力启用/显示字段（模型/effort/权限可用，槽位/Profile 按能力显隐）",
      formState.modelDisabled === !mockDesc.capabilities.models &&
        formState.effortDisabled === (mockDesc.capabilities.efforts.length === 0) &&
        formState.permissionDisabled === (mockDesc.capabilities.permission_modes.length === 0) &&
        formState.slotShown === (mockDesc.capabilities.slots === true) &&
        formState.profileShown === (mockDesc.capabilities.profiles === true),
      JSON.stringify(formState),
    );

    await page.fillInput('[data-testid="new-session-title"]', "交互自动化会话");
    await page.click('[data-testid="new-session-submit"]');
    await page.waitFor(
      `document.querySelector('[data-testid="new-session-modal"]') === null && document.querySelector(".session-title")?.textContent === "交互自动化会话"`,
      "创建会话并进入草稿视图",
      8000,
    );
    const session1 = await waitForSession(
      "交互自动化会话",
      (session) => session !== null,
      "会话创建后 API 快照存在",
    );
    const draftStatus = await page.selectorText(".status-badge");
    check(
      "新建 mock 会话进入草稿（标题正确 + 状态徽章「草稿」）",
      session1.harness === "mock" && session1.status === "draft" && draftStatus === "草稿",
      `id=${session1.id} status=${session1.status}`,
    );

    const draftPills = await page.pillLabels();
    check(
      "顶栏按 mock 能力展示控件（不含槽位/Profile）",
      draftPills.some((label) => label.startsWith("执行器：")) &&
        draftPills.some((label) => label.startsWith("模型：")) &&
        draftPills.some((label) => label.startsWith("推理强度：")) &&
        draftPills.some((label) => label.startsWith("权限模式：")) &&
        draftPills.some((label) => label.startsWith("工作目录：")) &&
        draftPills.some((label) => label.startsWith("槽位：")) === false &&
        draftPills.some((label) => label.startsWith("Profile：")) === false,
      JSON.stringify(draftPills),
    );

    // 发送第一条消息（mock）
    await page.fillInput(".composer-input", "你好，交互测试");
    await page.waitFor(
      `(() => { const btn = document.querySelector(".composer-btn-send"); return btn !== null && btn.disabled === false; })()`,
      "发送按钮可用",
      5000,
    );
    await page.click(".composer-btn-send");
    await page.waitForText("收到：你好，交互测试", 15000);
    await page.waitFor(`document.querySelector(".turn-usage") !== null`, "用量行出现", 10000);
    await page.waitFor(
      `document.querySelector(".tool-card") !== null && document.body.innerText.includes("mock_echo")`,
      "工具卡片出现",
      10000,
    );
    await page.waitFor(
      `document.querySelector(".composer-btn-stop") === null && document.querySelector(".status-badge-idle") !== null`,
      "首轮完成回到空闲",
      20000,
    );
    const firstBody = await page.bodyText();
    const firstTool = await page.selectorText(".tool-card");
    const firstUsage = await page.selectorText(".turn-usage");
    check(
      "发送消息后渲染助手文本（回显 + 完成文案）",
      firstBody.includes("收到：你好，交互测试") && firstBody.includes("模拟执行完成"),
    );
    check(
      "工具卡片渲染 mock_echo 且状态为成功",
      firstTool !== null && firstTool.includes("mock_echo") && firstTool.includes("成功"),
      firstTool?.slice(0, 120) ?? "",
    );
    check(
      "用量行渲染（输入/输出/缓存读/缓存写/总计/来源 provider）",
      firstUsage !== null &&
        /输入 \d+ · 输出 \d+ · 缓存读 \d+ · 缓存写 \d+ · 总计 \d+ · 来源 provider/.test(firstUsage),
      firstUsage ?? "",
    );

    // chips 插入输入框（[notool]）
    await page.clickByText(".composer-chips .chip", "[notool]");
    await page.waitFor(
      `(() => { const el = document.querySelector(".composer-input"); return el !== null && el.value.includes("[notool]"); })()`,
      "chips 插入 [notool]",
      5000,
    );
    const valueWithChip = await page.evaluate(`document.querySelector(".composer-input").value`);
    check("mock 指令 chips 可插入输入框（[notool]）", valueWithChip.includes("[notool]"), JSON.stringify(valueWithChip));
    await page.fillInput(".composer-input", "");

    // [slow] + 停止
    await page.clickByText(".composer-chips .chip", "[slow]");
    await page.waitFor(
      `(() => { const el = document.querySelector(".composer-input"); return el !== null && el.value.includes("[slow]"); })()`,
      "chips 插入 [slow]",
      5000,
    );
    const valueWithSlow = await page.evaluate(`document.querySelector(".composer-input").value`);
    check("mock 指令 chips 可插入输入框（[slow]）", valueWithSlow.includes("[slow]"), JSON.stringify(valueWithSlow));
    await page.fillInput(".composer-input", "[slow] 慢一点");
    await page.waitFor(
      `(() => { const btn = document.querySelector(".composer-btn-send"); return btn !== null && btn.disabled === false; })()`,
      "发送按钮可用（slow）",
      5000,
    );
    await page.click(".composer-btn-send");
    await page.waitFor(
      `document.querySelector(".composer-btn-stop") !== null && (document.querySelector(".status-badge")?.innerText || "").includes("运行中")`,
      "进入运行中状态（[slow]）",
      10000,
    );
    check("发送 [slow] 后进入运行中并出现停止按钮", true);
    const allPillsDisabledWhileRunning = await page.evaluate(
      `Array.from(document.querySelectorAll(".session-controls button.pill")).every((b) => b.disabled === true)`,
    );
    check("运行中顶栏全部配置控件禁用", allPillsDisabledWhileRunning === true);
    await page.click(".composer-btn-stop");
    await page.waitForText("本轮已取消", 12000);
    await page.waitFor(
      `document.querySelector(".composer-btn-stop") === null && document.querySelector(".status-badge-idle") !== null`,
      "取消后会话恢复空闲",
      12000,
    );
    check("点击停止后出现 cancelled 状态条（本轮已取消）", (await page.bodyText()).includes("本轮已取消"));

    // ------------------------------------------------------------------
    section("3. 顶栏标题重命名 → 侧栏标题同步");
    // ------------------------------------------------------------------
    await page.click(".title-button");
    await page.waitFor(`document.querySelector(".title-input") !== null`, "标题进入编辑态", 5000);
    await page.fillInput(".title-input", "重命名后的会话");
    await page.pressKey("Enter", { code: "Enter", vk: 13 });
    await page.waitFor(
      `document.querySelector(".session-title")?.textContent === "重命名后的会话"`,
      "顶栏标题更新",
      10000,
    );
    await page.waitFor(
      `document.querySelector(".session-item.is-active .session-item-title")?.textContent === "重命名后的会话"`,
      "侧栏标题同步更新",
      10000,
    );
    await waitForSession(
      "重命名后的会话",
      (session) => session !== null && session.id === session1.id,
      "重命名 PATCH 写入 API 快照",
    );
    check("顶栏重命名后侧栏标题同步更新", true);

    // ------------------------------------------------------------------
    section("4. 选择器交互：effort / 权限模式 / 自定义模型 → 第二条消息确认生效");
    // ------------------------------------------------------------------
    await page.openPicker("推理强度：");
    const effortLabels = await page.pickerOptionLabels();
    check(
      "effort 选项来自 mock descriptor（含其全部取值）",
      mockDesc.capabilities.efforts.every((value) => effortLabels.includes(value)),
      JSON.stringify(effortLabels),
    );
    await page.pickOption("medium");
    await page.waitFor(
      `Array.from(document.querySelectorAll("button.pill")).some((b) => (b.getAttribute("aria-label") || "").startsWith("推理强度：") && (b.getAttribute("aria-label") || "").includes("medium"))`,
      "effort 选中态更新为 medium",
      6000,
    );
    await waitForSession("重命名后的会话", (session) => session.effort === "medium", "effort=medium 写入快照");
    check("effort 选择 medium 并写入会话快照", true);

    await page.openPicker("权限模式：");
    const permissionLabels = await page.pickerOptionLabels();
    check(
      "权限模式选项来自 mock descriptor（含其全部取值）",
      mockDesc.capabilities.permission_modes.every((value) => permissionLabels.includes(value)),
      JSON.stringify(permissionLabels),
    );
    await page.pickOption("plan");
    await page.waitFor(
      `Array.from(document.querySelectorAll("button.pill")).some((b) => (b.getAttribute("aria-label") || "").startsWith("权限模式：") && (b.getAttribute("aria-label") || "").includes("plan"))`,
      "权限模式选中态更新为 plan",
      6000,
    );
    await waitForSession(
      "重命名后的会话",
      (session) => session.permission_mode === "plan",
      "permission_mode=plan 写入快照",
    );
    check("权限模式选择 plan 并写入会话快照", true);

    await page.openPicker("模型：");
    await page.fillInput(".picker-footer input.text-input", "mock-custom-ui");
    await page.click('.picker-footer button[type="submit"]');
    await page.waitFor(
      `Array.from(document.querySelectorAll("button.pill")).some((b) => (b.getAttribute("aria-label") || "").startsWith("模型：") && (b.getAttribute("aria-label") || "").includes("mock-custom-ui"))`,
      "模型 pill 显示自定义模型 ID",
      6000,
    );
    await waitForSession("重命名后的会话", (session) => session.model === "mock-custom-ui", "自定义模型写入快照");
    check("自定义模型 ID（mock-custom-ui）写入会话快照", true);
    const sidebarModel = await page.selectorText(".session-item.is-active .session-item-model");
    check("侧栏会话项同步显示自定义模型", sidebarModel === "mock-custom-ui", sidebarModel ?? "");

    await page.fillInput(".composer-input", "配置生效检查");
    await page.waitFor(
      `(() => { const btn = document.querySelector(".composer-btn-send"); return btn !== null && btn.disabled === false; })()`,
      "发送按钮可用（第二条）",
      5000,
    );
    await page.click(".composer-btn-send");
    await page.waitForText("收到：配置生效检查", 15000);
    await page.waitFor(
      `document.querySelector(".composer-btn-stop") === null && document.querySelector(".status-badge-idle") !== null && document.querySelectorAll(".tool-card").length >= 2`,
      "第二条消息完成（空闲 + 新工具卡片）",
      20000,
    );
    const startedEvent = await waitForSessionEvent(
      session1.id,
      (event) =>
        event.type === "turn.started" &&
        event.data?.harness === "mock" &&
        event.data?.model === "mock-custom-ui" &&
        event.data?.effort === "medium" &&
        event.data?.permission_mode === "plan",
      "turn.started 携带自定义 model / effort / permission_mode",
    );
    check(
      "第二条消息生效：turn.started 记录 mock / mock-custom-ui / medium / plan",
      true,
      JSON.stringify(startedEvent.data),
    );

    // ------------------------------------------------------------------
    section("5. 草稿态切换 harness：mock → cc-haha（仅草稿，不发送）→ mock 后发送");
    // ------------------------------------------------------------------
    if (ccDesc === undefined) {
      check("后端注册了 cc-haha 执行器", false, "descriptors 中缺少 cc-haha");
    } else if (ccDesc.availability !== "ready") {
      check("cc-haha 当前可用（用于草稿切换验证）", false, `availability=${ccDesc.availability}`);
    } else {
      await page.click(".new-session-btn");
      await page.waitFor(
        `document.querySelector('[data-testid="new-session-modal"]') !== null`,
        "新建会话面板打开（草稿切换）",
        5000,
      );
      await page.clickByText(".harness-option", mockDesc.name);
      await page.fillInput('[data-testid="new-session-title"]', "切换执行器草稿");
      await page.click('[data-testid="new-session-submit"]');
      await page.waitFor(
        `document.querySelector('[data-testid="new-session-modal"]') === null && document.querySelector(".session-title")?.textContent === "切换执行器草稿"`,
        "草稿会话创建并进入",
        8000,
      );
      const draft = await waitForSession(
        "切换执行器草稿",
        (session) => session !== null,
        "草稿会话快照存在",
      );
      check(
        "创建草稿会话（mock，未发送消息、未锁定）",
        draft.harness === "mock" && draft.status === "draft" && draft.harness_locked === false,
        `id=${draft.id}`,
      );

      // 草稿先设置自定义模型 + high + plan，用于验证切换后的能力更新
      await page.openPicker("模型：");
      await page.fillInput(".picker-footer input.text-input", "mock-custom-draft");
      await page.click('.picker-footer button[type="submit"]');
      await waitForSession("切换执行器草稿", (session) => session.model === "mock-custom-draft", "草稿自定义模型生效");
      await page.openPicker("推理强度：");
      await page.pickOption("high");
      await waitForSession("切换执行器草稿", (session) => session.effort === "high", "草稿 effort=high");
      await page.openPicker("权限模式：");
      await page.pickOption("plan");
      await waitForSession("切换执行器草稿", (session) => session.permission_mode === "plan", "草稿 permission_mode=plan");

      // mock → cc-haha（只切草稿，不发送）
      await page.openPicker("执行器：");
      const harnessLabels = await page.pickerOptionLabels();
      check(
        "执行器选择器列出 mock 与 cc-haha",
        harnessLabels.includes(mockDesc.name) && harnessLabels.includes(ccDesc.name),
        JSON.stringify(harnessLabels),
      );
      await page.pickOption(ccDesc.name);
      await waitForSession("切换执行器草稿", (session) => session.harness === "cc-haha", "会话切换为 cc-haha");
      await page.waitFor(
        `Array.from(document.querySelectorAll("button.pill")).some((b) => (b.getAttribute("aria-label") || "").startsWith("执行器：") && (b.getAttribute("aria-label") || "").includes("cc-haha"))`,
        "顶栏执行器 pill 更新为 cc-haha",
        8000,
      );
      const ccDefaultModel = ccDesc.models.find((model) => model.is_default === true) ?? ccDesc.models[0];
      const settled = await waitForSession(
        "切换执行器草稿",
        (session) => {
          if (session === null || session.harness !== "cc-haha") return false;
          if (ccDefaultModel !== undefined && session.model !== ccDefaultModel.id) return false;
          if (session.effort !== null && !ccDesc.capabilities.efforts.includes(session.effort)) return false;
          if (
            session.permission_mode !== null &&
            !ccDesc.capabilities.permission_modes.includes(session.permission_mode)
          ) {
            return false;
          }
          if (!ccDesc.capabilities.slots && session.harness_slot !== null) return false;
          if (!ccDesc.capabilities.profiles && session.harness_profile !== null) return false;
          return true;
        },
        "cc-haha 草稿快照符合新能力（默认模型重置、无不适配字段）",
        10000,
      );
      check(
        "切换 cc-haha 后模型重置为 cc-haha 默认模型",
        ccDefaultModel === undefined || settled.model === ccDefaultModel.id,
        `model=${settled.model}`,
      );
      check(
        "切换后仍为草稿且未锁定（仅切换草稿，未向 cc-haha 发送消息）",
        settled.status === "draft" &&
          settled.harness_locked === false &&
          settled.harness_session_id === null,
      );
      const ccModelPill = await page.evaluate(
        `(() => { const b = Array.from(document.querySelectorAll("button.pill")).find((n) => (n.getAttribute("aria-label") || "").startsWith("模型：")); return b ? b.getAttribute("aria-label") : ""; })()`,
      );
      check(
        "顶栏模型选择器按 cc-haha descriptor 显示默认模型",
        ccDefaultModel === undefined ||
          ccModelPill.includes(ccDefaultModel.label) ||
          ccModelPill.includes(ccDefaultModel.id),
        ccModelPill,
      );

      await page.openPicker("推理强度：");
      const ccEffortLabels = await page.pickerOptionLabels();
      await page.closePicker();
      check(
        "effort 选项按 cc-haha 能力更新（含其全部取值）",
        ccDesc.capabilities.efforts.length > 0 &&
          ccDesc.capabilities.efforts.every((value) => ccEffortLabels.includes(value)),
        JSON.stringify(ccEffortLabels),
      );

      await page.openPicker("权限模式：");
      const ccPermissionLabels = await page.pickerOptionLabels();
      await page.closePicker();
      check(
        "权限模式选项按 cc-haha 能力更新（含其全部取值）",
        ccDesc.capabilities.permission_modes.length > 0 &&
          ccDesc.capabilities.permission_modes.every((value) => ccPermissionLabels.includes(value)),
        JSON.stringify(ccPermissionLabels),
      );

      const ccPills = await page.pillLabels();
      check(
        "槽位/Profile 控件显隐按 cc-haha 能力决定",
        (ccDesc.capabilities.slots === true) === ccPills.some((label) => label.startsWith("槽位：")) &&
          (ccDesc.capabilities.profiles === true) === ccPills.some((label) => label.startsWith("Profile：")),
      );

      // cc-haha → mock
      await page.openPicker("执行器：");
      await page.pickOption(mockDesc.name);
      const mockDefaultModel = mockDesc.models.find((model) => model.is_default === true) ?? mockDesc.models[0];
      const backToMock = await waitForSession(
        "切换执行器草稿",
        (session) =>
          session !== null &&
          session.harness === "mock" &&
          (mockDefaultModel === undefined || session.model === mockDefaultModel.id),
        "会话切回 mock 并重置默认模型",
        10000,
      );
      check(
        "切回 mock 后模型重置为 mock 默认模型",
        mockDefaultModel === undefined || backToMock.model === mockDefaultModel.id,
        `model=${backToMock.model}`,
      );
      const backModelPill = await page.evaluate(
        `(() => { const b = Array.from(document.querySelectorAll("button.pill")).find((n) => (n.getAttribute("aria-label") || "").startsWith("模型：")); return b ? b.getAttribute("aria-label") : ""; })()`,
      );
      check(
        "顶栏模型选择器切回 mock 默认模型",
        mockDefaultModel === undefined ||
          backModelPill.includes(mockDefaultModel.label) ||
          backModelPill.includes(mockDefaultModel.id),
        backModelPill,
      );

      await page.openPicker("推理强度：");
      const backEffortLabels = await page.pickerOptionLabels();
      await page.closePicker();
      const ccOnlyEfforts = ccDesc.capabilities.efforts.filter(
        (value) => !mockDesc.capabilities.efforts.includes(value),
      );
      check(
        "切回 mock 后 effort 选项恢复为 mock 能力（不再含 cc-haha 独有取值）",
        mockDesc.capabilities.efforts.every((value) => backEffortLabels.includes(value)) &&
          ccOnlyEfforts.every((value) => !backEffortLabels.includes(value)),
        `mock 选项=${JSON.stringify(backEffortLabels)}；cc-haha 独有=${JSON.stringify(ccOnlyEfforts)}`,
      );

      // 切回 mock 后发送仍用 mock
      await page.fillInput(".composer-input", "切回 mock 后发送");
      await page.waitFor(
        `(() => { const btn = document.querySelector(".composer-btn-send"); return btn !== null && btn.disabled === false; })()`,
        "发送按钮可用（切回 mock）",
        5000,
      );
      await page.click(".composer-btn-send");
      await page.waitForText("收到：切回 mock 后发送", 15000);
      await page.waitFor(
        `document.querySelector(".composer-btn-stop") === null && document.querySelector(".status-badge-idle") !== null && document.querySelector(".tool-card") !== null`,
        "切回 mock 后本轮完成",
        20000,
      );
      const mockTurn = await waitForSessionEvent(
        draft.id,
        (event) => event.type === "turn.started",
        "切回 mock 后的 turn.started",
      );
      check(
        "切回 mock 后发送的消息由 mock 执行器处理",
        mockTurn.data.harness === "mock" &&
          (mockDefaultModel === undefined || mockTurn.data.model === mockDefaultModel.id),
        JSON.stringify(mockTurn.data),
      );
      const lockedAfterSend = await waitForSession(
        "切换执行器草稿",
        (session) => session.harness_locked === true && session.harness === "mock",
        "发送后会话锁定为 mock",
      );
      check("切回 mock 发送后 harness 锁定为 mock", lockedAfterSend.harness === "mock" && lockedAfterSend.harness_locked === true);
    }

    // ------------------------------------------------------------------
    section("5b. 槽位 / Profile（仅当当前存在支持该能力的可用执行器时执行）");
    // ------------------------------------------------------------------
    const slotHarness = descriptors.find(
      (item) =>
        item.availability === "ready" && (item.capabilities.slots === true || item.capabilities.profiles === true),
    );
    if (slotHarness === undefined) {
      info("[SKIP] 当前没有 slots/profiles 为 true 的可用执行器；槽位/Profile 逻辑由单元测试覆盖");
    } else {
      await page.click(".new-session-btn");
      await page.waitFor(
        `document.querySelector('[data-testid="new-session-modal"]') !== null`,
        "新建会话面板打开（槽位/Profile）",
        5000,
      );
      await page.clickByText(".harness-option", slotHarness.name);
      const slotPresents = await page.evaluate(`({
        slot: document.querySelector('[data-testid="new-session-slot"]') !== null,
        profile: document.querySelector('[data-testid="new-session-profile"]') !== null,
      })`);
      check(
        "新建会话面板按能力显示槽位/Profile 输入",
        slotPresents.slot === (slotHarness.capabilities.slots === true) &&
          slotPresents.profile === (slotHarness.capabilities.profiles === true),
        JSON.stringify(slotPresents),
      );
      await page.fillInput('[data-testid="new-session-title"]', "槽位 Profile 草稿");
      if (slotHarness.capabilities.slots) {
        await page.fillInput('[data-testid="new-session-slot"]', "slot-alpha");
      }
      if (slotHarness.capabilities.profiles) {
        await page.fillInput('[data-testid="new-session-profile"]', "profile-beta");
      }
      await page.click('[data-testid="new-session-submit"]');
      await page.waitFor(
        `document.querySelector('[data-testid="new-session-modal"]') === null && document.querySelector(".session-title")?.textContent === "槽位 Profile 草稿"`,
        "槽位/Profile 草稿创建并进入",
        8000,
      );
      const slotSession = await waitForSession(
        "槽位 Profile 草稿",
        (session) =>
          session !== null &&
          (slotHarness.capabilities.slots ? session.harness_slot === "slot-alpha" : true) &&
          (slotHarness.capabilities.profiles ? session.harness_profile === "profile-beta" : true),
        "创建会话携带槽位/Profile 字段",
        10000,
      );
      check(
        "创建会话时携带 harness_slot / harness_profile",
        true,
        `slot=${slotSession.harness_slot} profile=${slotSession.harness_profile}`,
      );
      if (slotHarness.capabilities.slots) {
        await page.openPicker("槽位：");
        await page.fillInput(".picker-footer input.text-input", "slot-beta");
        await page.click('.picker-footer button[type="submit"]');
        await waitForSession("槽位 Profile 草稿", (session) => session.harness_slot === "slot-beta", "顶栏槽位 PATCH 生效");
        const slotPills = await page.pillLabels();
        check(
          "顶栏槽位输入可 PATCH harness_slot 且 pill 显示当前值",
          slotPills.some((label) => label.startsWith("槽位：") && label.includes("slot-beta")),
        );
      }
      if (slotHarness.capabilities.profiles) {
        await page.openPicker("Profile：");
        await page.fillInput(".picker-footer input.text-input", "profile-gamma");
        await page.click('.picker-footer button[type="submit"]');
        await waitForSession(
          "槽位 Profile 草稿",
          (session) => session.harness_profile === "profile-gamma",
          "顶栏 Profile PATCH 生效",
        );
        const profilePills = await page.pillLabels();
        check(
          "顶栏 Profile 输入可 PATCH harness_profile 且 pill 显示当前值",
          profilePills.some((label) => label.startsWith("Profile：") && label.includes("profile-gamma")),
        );
      }
    }

    // ------------------------------------------------------------------
    section("6. 主题切换 + 刷新保持；停后端 → 断线/离线提示 + Toast 关闭 → 重启恢复");
    // ------------------------------------------------------------------
    const themeBefore = await page.evaluate(
      `({ resolved: document.documentElement.dataset.theme || "", pref: localStorage.getItem("nexuscore.theme") || "" })`,
    );
    let themeAfter = themeBefore;
    for (let i = 0; i < 4 && themeAfter.pref !== "dark"; i += 1) {
      await page.click(".theme-btn");
      await sleep(180);
      themeAfter = await page.evaluate(
        `({ resolved: document.documentElement.dataset.theme || "", pref: localStorage.getItem("nexuscore.theme") || "" })`,
      );
    }
    check(
      "主题按钮可切换到深色主题（localStorage 记录 dark）",
      themeAfter.pref === "dark" && themeAfter.resolved === "dark",
      `before=${JSON.stringify(themeBefore)} after=${JSON.stringify(themeAfter)}`,
    );
    await page.reloadAndWait(
      `document.querySelector(".app-shell") !== null && document.body.innerText.includes("本地服务 · 已连接") && document.documentElement.dataset.theme === "dark"`,
      "刷新页面后保持深色主题并重新连接",
      30000,
    );
    const themePersisted = await page.evaluate(
      `({ resolved: document.documentElement.dataset.theme || "", pref: localStorage.getItem("nexuscore.theme") || "" })`,
    );
    check(
      "刷新页面后主题保持（data-theme=dark 且 localStorage=dark）",
      themePersisted.resolved === "dark" && themePersisted.pref === "dark",
      JSON.stringify(themePersisted),
    );

    // 停后端：断线横幅 + 刷新执行器失败 Toast（可关闭）
    killTree(backend.child);
    backend = null;
    await sleep(700);
    await page.waitFor(
      `document.body.innerText.includes("与本地服务的连接已断开")`,
      "断线横幅出现",
      12000,
    );
    check("停止后端后页面出现未连接/重连提示", (await page.bodyText()).includes("与本地服务的连接已断开"));

    await page.click('.harness-panel .icon-btn[aria-label="刷新执行器状态"]');
    await page.waitFor(`document.querySelector(".toast") !== null`, "刷新失败 Toast 出现", 10000);
    const toastText = await page.selectorText(".toast");
    check(
      "后端不可用时刷新执行器产生失败 Toast",
      toastText !== null && (toastText.includes("刷新执行器状态失败") || toastText.includes("未连接")),
      toastText?.replace(/\s+/g, " ").slice(0, 100) ?? "",
    );
    const toastCountBefore = await page.evaluate(`document.querySelectorAll(".toast").length`);
    await page.click(".toast .toast-close");
    await page.waitFor(
      `document.querySelectorAll(".toast").length < ${toastCountBefore}`,
      "Toast 可关闭",
      5000,
    );
    const toastCountAfter = await page.evaluate(`document.querySelectorAll(".toast").length`);
    check("Toast 可通过关闭按钮关闭", toastCountAfter < toastCountBefore, `${toastCountBefore} → ${toastCountAfter}`);

    // 后端仍停止：刷新页面进入离线兜底页
    await page.reloadAndWait(
      `document.body.innerText.includes("未连接到本地服务")`,
      "刷新后出现离线提示（未连接到本地服务）",
      25000,
    );
    check(
      "后端停止时刷新页面出现离线提示（未连接到本地服务）",
      (await page.bodyText()).includes("未连接到本地服务"),
    );

    // 重启后端（同数据目录/端口，新 token）：页面自动重试恢复
    backend = startBackend(dataDir, backendPort);
    await waitForBackend(backendPort, dataDir);
    await page.waitFor(
      `document.querySelector(".app-shell") !== null && document.body.innerText.includes("本地服务 · 已连接") && document.querySelectorAll(".session-item").length >= 2`,
      "后端重启后页面自动恢复并加载会话",
      30000,
    );
    const recoveredText = await page.bodyText();
    const recoveredRows = await page.evaluate(`document.querySelectorAll(".harness-row").length`);
    check(
      "重启后端后页面自动恢复连接并重新加载历史会话",
      recoveredText.includes("本地服务 · 已连接") && recoveredText.includes("重命名后的会话"),
    );
    check(
      "恢复后执行器状态条重新加载（mock + cc-haha）",
      recoveredRows >= 2,
      `rows=${recoveredRows}`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`异常终止：${message}`);
    console.log(`\n  [FAIL] 交互测试异常终止：${error instanceof Error ? error.stack ?? message : message}`);
  } finally {
    if (cdp) cdp.close();
    if (browser) killTree(browser);
    if (vite) killTree(vite.child);
    if (backend) killTree(backend.child);
    await sleep(800);
    for (const dir of [dataDir, profileDir]) {
      for (let i = 0; i < 6; i += 1) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          break;
        } catch {
          await sleep(300);
        }
      }
    }
  }

  section("7. 环境清理检查");
  await sleep(300);
  const homeExistsAfter = fs.existsSync(HOME_NEXUSCORE);
  check(
    "未创建 ~/.nexuscore（与运行前状态一致）",
    homeExistsAfter === homeExistedBefore,
    `before=${homeExistedBefore} after=${homeExistsAfter}`,
  );
  check("临时数据目录已清理", !fs.existsSync(dataDir));
  check("浏览器用户目录已清理", !fs.existsSync(profileDir));
  check("Vite 5173 已释放", await waitPortFree(5173));
  check("后端端口已释放", backendPort !== null ? await waitPortFree(backendPort) : true, `port=${backendPort}`);
  check("浏览器 CDP 端口已释放", cdpPort !== null ? await waitPortFree(cdpPort) : true, `port=${cdpPort}`);

  console.log(`\n===== 交互测试 SUMMARY：PASS ${passed} / FAIL ${failures.length} =====`);
  if (failures.length > 0) {
    for (const failure of failures) console.log(`  - FAIL: ${failure}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("\n交互测试脚本异常终止：", error);
  process.exitCode = 1;
});
