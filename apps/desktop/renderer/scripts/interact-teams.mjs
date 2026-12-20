#!/usr/bin/env node
/**
 * NexusCore 团队工作区真实浏览器交互自动化测试（零新依赖）。
 *
 * 用法（仓库根目录）：
 *   node apps/desktop/renderer/scripts/interact-teams.mjs
 *
 * 技术路线与 apps/desktop/renderer/scripts/interact.mjs 相同（脚本独立可运行，不 import）：
 *  - 临时数据目录 + apps/server/dist/main.js（非默认端口）+ Vite dev（5173）+ 无头 Edge/Chrome；
 *  - 通过 CDP（Node 内置 fetch + 全局 WebSocket）驱动真实页面；
 *  - 绝不写 ~/.nexuscore；只用 mock 执行器，不向真实 harness 发消息。
 *
 * 覆盖：页面就绪 → 预置父会话 → UI 新建团队 → 成员面板（暂停/恢复/打开会话）→
 *  消息广播 + 自动回复闭环 → 任务板（完成 / 尝试记录 / 未指派任务取消）→
 *  团队暂停 / 恢复 / 归档 → 事件流 → 刷新恢复 → 清理守卫。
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
const START_BACKEND_PORT = Number(process.env["NEXUSCORE_INTERACT_BACKEND_PORT"] ?? "43129");
const START_CDP_PORT = Number(process.env["NEXUSCORE_INTERACT_CDP_PORT"] ?? "43221");
const TEAM_NAME = "浏览器攻坚队";
const PARENT_TITLE = "团队父会话";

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
    env: { ...process.env, NEXUSCORE_DATA_DIR: dataDir, NEXUSCORE_PORT: String(port) },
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
    if (this.closed || this.ws === null) return Promise.reject(new Error("CDP 未连接"));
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

  /** 原生 <select> 赋值：先断言存在该 value 的 <option>，再走原型 setter + change 事件。 */
  async function selectValue(selector, value) {
    const result = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return "missing";
      if (el.disabled === true) return "disabled";
      const has = Array.from(el.options).some((opt) => opt.value === ${JSON.stringify(value)});
      if (!has) return "no-option:" + Array.from(el.options).map((opt) => opt.value).join("|");
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      if (setter) setter.call(el, ${JSON.stringify(value)});
      else el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return "ok:" + el.value;
    })()`);
    if (typeof result !== "string" || !result.startsWith("ok:")) {
      throw new Error(`下拉赋值失败（${result}）：${selector} → ${JSON.stringify(value)}`);
    }
    return result.slice(3);
  }

  /** 按 <option> 文本包含关系选择。 */
  async function selectByLabelContains(selector, textPart) {
    const value = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const opt = Array.from(el.options).find((item) =>
        (item.textContent || "").includes(${JSON.stringify(textPart)}),
      );
      return opt ? opt.value : null;
    })()`);
    if (value === null) {
      throw new Error(`下拉中找不到文本含「${textPart}」的选项：${selector}`);
    }
    return selectValue(selector, value);
  }

  async function selectValueOf(selector) {
    return evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.value : null; })()`,
    );
  }

  async function bodyText() {
    return evaluate(`document.body.innerText`);
  }

  async function selectorText(selector) {
    return evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? (el.textContent || "").trim() : null; })()`,
    );
  }

  /** 在包含指定标题的卡片里点击文本匹配的按钮。 */
  async function clickInCard(cardSelector, titleText, buttonText) {
    const result = await evaluate(`(() => {
      const cards = Array.from(document.querySelectorAll(${JSON.stringify(cardSelector)}));
      const card = cards.find((el) => (el.textContent || "").includes(${JSON.stringify(titleText)}));
      if (!card) return "no-card";
      const btn = Array.from(card.querySelectorAll("button")).find((el) =>
        (el.textContent || "").replace(/\\s+/g, " ").trim().includes(${JSON.stringify(buttonText)}),
      );
      if (!btn) return "no-button:" + Array.from(card.querySelectorAll("button")).map((b) => (b.textContent || "").trim()).join("|");
      if (btn.disabled === true) return "disabled";
      btn.scrollIntoView({ block: "center", inline: "nearest" });
      btn.click();
      return "ok";
    })()`);
    if (result !== "ok") {
      throw new Error(`卡片内点击失败（${result}）：${cardSelector} / ${titleText} / ${buttonText}`);
    }
  }

  /** 包含指定标题的卡片文本。 */
  async function cardText(cardSelector, titleText) {
    return evaluate(`(() => {
      const cards = Array.from(document.querySelectorAll(${JSON.stringify(cardSelector)}));
      const card = cards.find((el) => (el.textContent || "").includes(${JSON.stringify(titleText)}));
      return card ? (card.textContent || "").replace(/\\s+/g, " ").trim() : null;
    })()`);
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
    selectValue,
    selectByLabelContains,
    selectValueOf,
    bodyText,
    selectorText,
    clickInCard,
    cardText,
    waitForText,
    reloadAndWait,
  };
}

async function main() {
  const homeExistedBefore = fs.existsSync(HOME_NEXUSCORE);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexuscore-teams-"));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexuscore-teams-cdp-"));
  console.log(`数据目录（临时）：${dataDir}`);
  console.log(`浏览器用户目录（临时）：${profileDir}`);
  console.log(`~/.nexuscore 运行前是否存在：${homeExistedBefore}`);

  let backend = null;
  let vite = null;
  let browser = null;
  let cdp = null;
  let backendPort = null;
  let cdpPort = null;
  let page = null;
  let teamId = null;

  try {
    if (!(await isPortFree(5173))) {
      throw new Error("端口 5173 已被占用：请先释放 Vite dev 端口再运行本脚本");
    }
    backendPort = await findFreePort(START_BACKEND_PORT);
    cdpPort = await findFreePort(START_CDP_PORT);
    info(`后端端口 ${backendPort} / CDP 端口 ${cdpPort}`);

    backend = startBackend(dataDir, backendPort);
    await waitForBackend(backendPort, dataDir);
    vite = startVite(dataDir);
    await waitForVite();

    const browserPath = findBrowser();
    if (browserPath === null) throw new Error("找不到 Edge / Chrome 可执行文件");
    browser = startBrowser(browserPath, profileDir, cdpPort);
    const wsUrl = await waitForCdpTarget(cdpPort);
    cdp = new CdpClient(wsUrl);
    await cdp.connect();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.__nxcErrors = [];
        window.addEventListener("error", (e) => window.__nxcErrors.push(String(e.message || e)));
        window.addEventListener("unhandledrejection", (e) => window.__nxcErrors.push("unhandledrejection: " + String(e.reason)));`,
    });
    page = createPage(cdp);

    // ------------------------------------------------------------------
    section("1. 环境与页面就绪");
    // ------------------------------------------------------------------
    await cdp.send("Page.navigate", { url: VITE_URL });
    await page.waitFor(
      `document.body.innerText.includes("本地服务 · 已连接")`,
      "页面出现「本地服务 · 已连接」",
      30000,
    );
    await page.waitFor(`document.querySelector('[data-testid="sidebar-new-team"]') !== null`, "侧栏新建团队按钮出现", 20000);
    check("页面加载完成且侧栏出现「新建团队」按钮", true);
    check("~/.nexuscore 运行前状态已记录", true, `exists=${homeExistedBefore}`);

    // ------------------------------------------------------------------
    section("2. 预置父会话 + UI 新建团队");
    // ------------------------------------------------------------------
    const created = await apiCall("POST", "/api/v1/sessions", { harness: "mock", title: PARENT_TITLE });
    const parentId = created.json?.session?.id ?? created.json?.id ?? null;
    check("通过 API 预置父会话（mock）", created.status < 300 && typeof parentId === "string", `HTTP ${created.status}`);

    await page.reloadAndWait(
      `document.body.innerText.includes("本地服务 · 已连接") && Array.from(document.querySelectorAll(".session-item")).some((el) => (el.textContent || "").includes(${JSON.stringify(PARENT_TITLE)}))`,
      "刷新后侧栏出现父会话项",
      30000,
    );
    check("刷新后侧栏出现「团队父会话」会话项", true);
    await page.clickByText(".session-item", PARENT_TITLE);
    await sleep(300);

    await page.click('[data-testid="sidebar-new-team"]');
    await page.waitFor(`document.querySelector('[data-testid="team-create-panel"]') !== null`, "新建团队面板出现", 15000);
    check("点击「新建团队」后出现创建面板", true);

    await page.fillInput('[data-testid="team-create-name"]', TEAM_NAME);
    const parentValue = await page.selectValueOf('[data-testid="team-create-parent"]');
    if (parentValue !== parentId) {
      await page.selectValue('[data-testid="team-create-parent"]', parentId);
    }
    const parentAfter = await page.selectValueOf('[data-testid="team-create-parent"]');
    check("父会话下拉已选中预置父会话", parentAfter === parentId, `value=${parentAfter}`);

    await page.fillInput('[data-testid="team-create-lead-name"]', "领队");
    await page.selectValue('[data-testid="team-create-lead-harness"]', "mock");
    await page.fillInput('[data-testid="team-create-member-name-0"]', "甲");
    await page.selectValue('[data-testid="team-create-member-harness-0"]', "mock");
    await page.click('[data-testid="team-create-add-member"]');
    await page.waitFor(
      `document.querySelector('[data-testid="team-create-member-name-1"]') !== null`,
      "第二行成员输入框出现",
      8000,
    );
    await page.fillInput('[data-testid="team-create-member-name-1"]', "乙");
    await page.selectValue('[data-testid="team-create-member-harness-1"]', "mock");
    await page.click('[data-testid="team-create-submit"]');

    // ------------------------------------------------------------------
    section("3. 创建成功断言");
    // ------------------------------------------------------------------
    await page.waitFor(`document.querySelector('[data-testid="team-workspace"]') !== null`, "团队工作区出现", 20000);
    const title = await page.selectorText('[data-testid="team-title"]');
    check("团队工作区出现且标题含「浏览器攻坚队」", typeof title === "string" && title.includes(TEAM_NAME), title ?? "");
    const statusText = await page.selectorText('[data-testid="team-status"]');
    check("团队状态显示「进行中」", typeof statusText === "string" && statusText.includes("进行中"), statusText ?? "");

    const memberInfo = await page.evaluate(`(() => {
      const cards = Array.from(document.querySelectorAll(".team-member-card"));
      return { count: cards.length, text: cards.map((c) => (c.textContent || "").replace(/\\s+/g, " ").trim()) };
    })()`);
    const hasAllNames = ["领队", "甲", "乙"].every((n) => memberInfo.text.some((t) => t.includes(n)));
    check("成员卡数量 ≥ 3 且含「领队」「甲」「乙」", memberInfo.count >= 3 && hasAllNames, `count=${memberInfo.count}`);

    await page.waitFor(
      `Array.from(document.querySelectorAll('[data-testid^="sidebar-team-"]')).some((el) => (el.textContent || "").includes(${JSON.stringify(TEAM_NAME)}))`,
      "侧栏团队区出现该团队",
      15000,
    );
    check("侧栏团队区出现「浏览器攻坚队」", true);

    const teamsRes = await apiCall("GET", "/api/v1/teams");
    const teams = Array.isArray(teamsRes.json?.teams) ? teamsRes.json.teams : [];
    const team = teams.find((t) => t.name === TEAM_NAME) ?? null;
    teamId = team?.id ?? null;
    check("GET /api/v1/teams 复核存在 1 个 active 团队", teams.filter((t) => t.status === "active").length === 1, `total=${teams.length}`);
    const detailRes = await apiCall("GET", `/api/v1/teams/${teamId}`);
    const members = Array.isArray(detailRes.json?.members) ? detailRes.json.members : [];
    check("后端团队详情含 3 个成员", members.length === 3, `members=${members.length}`);

    // ------------------------------------------------------------------
    section("4. 成员面板操作（暂停 / 恢复 / 打开会话）");
    // ------------------------------------------------------------------
    const jiaId = members.find((m) => m.name === "甲")?.id ?? null;
    await page.clickInCard('[data-testid="team-member-甲"]', "甲", "暂停");
    await page.waitFor(
      `(document.querySelector('[data-testid="team-member-甲"]')?.textContent || "").includes("已暂停")`,
      "甲 卡片显示「已暂停」",
      15000,
    );
    check("暂停成员「甲」后卡片显示「已暂停」", true);

    await page.clickInCard('[data-testid="team-member-甲"]', "甲", "恢复");
    await page.waitFor(
      `(document.querySelector('[data-testid="team-member-甲"]')?.textContent || "").includes("空闲")`,
      "甲 卡片恢复为「空闲」",
      15000,
    );
    check("恢复成员「甲」后卡片回到「空闲」", true);

    // 产品按钮文案为 zhCN.team.members.openSession =「打开会话」，testid 为 team-member-<id>-open
    if (typeof jiaId === "string" && jiaId.length > 0) {
      await page.click(`[data-testid="team-member-${jiaId}-open"]`);
    } else {
      await page.clickInCard('[data-testid="team-member-甲"]', "甲", "打开会话");
    }
    await page.waitFor(
      `document.querySelector('[data-testid="team-workspace"]') === null && document.querySelector(".main-area") !== null && (document.querySelector(".main-area").textContent || "").includes("甲")`,
      "主区域切到「甲」的会话视图",
      20000,
    );
    const mainText = await page.evaluate(
      `(() => { const el = document.querySelector(".main-area"); return el ? (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 160) : ""; })()`,
    );
    check("点击「打开会话」后主区域出现含「甲」的会话视图", mainText.includes("甲"), mainText.slice(0, 80));

    await page.clickByText('[data-testid^="sidebar-team-"]', TEAM_NAME);
    await page.waitFor(`document.querySelector('[data-testid="team-workspace"]') !== null`, "回到团队工作区", 20000);
    check("点击侧栏团队项后回到团队工作区", true);
    info(`甲 memberId=${jiaId}`);

    // ------------------------------------------------------------------
    section("5. 消息广播与自动回复闭环");
    // ------------------------------------------------------------------
    await page.click('[data-testid="team-tab-messages"]');
    await page.waitFor(
      `document.querySelector('[data-testid="team-tab-panel-messages"]') !== null`,
      "消息面板出现",
      15000,
    );
    await page.selectByLabelContains('[data-testid="team-msg-from"]', "领队");
    await page.selectValue('[data-testid="team-msg-kind"]', "broadcast");
    await page.fillInput('[data-testid="team-msg-body"]', "请各位报到");
    await page.click('[data-testid="team-msg-send"]');

    await page.waitFor(
      `(() => {
        const el = document.querySelector('[data-testid="team-messages-history"]');
        if (!el) return false;
        const t = el.textContent || "";
        return t.includes("请各位报到") && (t.match(/自动回复/g) || []).length >= 2;
      })()`,
      "消息记录出现「请各位报到」且自动回复 ≥ 2 条",
      20000,
    );
    check("消息记录出现广播内容且「自动回复」≥ 2 次", true);

    const eventsRes = await apiCall("GET", `/api/v1/teams/${teamId}/events?after_seq=0&limit=200`);
    const events = Array.isArray(eventsRes.json?.events) ? eventsRes.json.events : [];
    const msgEvents = events.filter((e) => e.type === "message.created");
    const autoEvents = msgEvents.filter((e) => e.data?.message?.auto_reply === true);
    check(
      "后端事件 message.created ≥ 3 且 auto_reply ≥ 2",
      msgEvents.length >= 3 && autoEvents.length >= 2,
      `message.created=${msgEvents.length} auto_reply=${autoEvents.length}`,
    );

    // 私信（加分项）
    try {
      const beforeCount = await page.evaluate(
        `document.querySelectorAll('[data-testid="team-messages-history"] .team-msg-item').length`,
      );
      await page.selectValue('[data-testid="team-msg-kind"]', "dm");
      await page.waitFor(`document.querySelector('[data-testid="team-msg-to"]') !== null`, "收件人下拉出现", 8000);
      await page.selectByLabelContains('[data-testid="team-msg-to"]', "甲");
      await page.fillInput('[data-testid="team-msg-body"]', "单独问你");
      await page.click('[data-testid="team-msg-send"]');
      await page.waitFor(
        `(() => {
          const el = document.querySelector('[data-testid="team-messages-history"]');
          if (!el) return false;
          return (el.textContent || "").includes("单独问你") && el.querySelectorAll(".team-msg-item").length > ${beforeCount};
        })()`,
        "私信「单独问你」出现在消息记录",
        20000,
      );
      check("发送私信「单独问你」后记录数增加且包含该内容", true);
    } catch (error) {
      check("发送私信「单独问你」后记录数增加且包含该内容", false, String(error));
    }

    // ------------------------------------------------------------------
    section("6. 任务板全流程");
    // ------------------------------------------------------------------
    await page.click('[data-testid="team-tab-tasks"]');
    await page.waitFor(
      `document.querySelector('[data-testid="team-tab-panel-tasks"]') !== null`,
      "任务面板出现",
      15000,
    );
    await page.fillInput('[data-testid="team-task-title"]', "冒烟任务一");
    await page.fillInput('[data-testid="team-task-description"]', "请完成并总结");
    await page.selectByLabelContains('[data-testid="team-task-assignee"]', "甲");
    await page.click('[data-testid="team-task-create"]');

    await page.waitFor(
      `Array.from(document.querySelectorAll('[data-testid="team-task-card"]')).some((el) => (el.textContent || "").includes("冒烟任务一"))`,
      "任务卡「冒烟任务一」出现",
      15000,
    );
    check("新建任务后出现「冒烟任务一」任务卡", true);

    await page.waitFor(
      `(() => {
        const card = Array.from(document.querySelectorAll('[data-testid="team-task-card"]')).find((el) => (el.textContent || "").includes("冒烟任务一"));
        if (!card) return false;
        const t = card.textContent || "";
        return t.includes("成功") && card.querySelector(".team-task-summary") !== null;
      })()`,
      "任务「冒烟任务一」变为成功并出现结果摘要",
      20000,
    );
    const doneCardText = await page.cardText('[data-testid="team-task-card"]', "冒烟任务一");
    check("任务「冒烟任务一」状态为「成功」且出现结果摘要", true, (doneCardText ?? "").slice(0, 120));

    await page.clickInCard('[data-testid="team-task-card"]', "冒烟任务一", "尝试");
    await page.waitFor(
      `(() => {
        const card = Array.from(document.querySelectorAll('[data-testid="team-task-card"]')).find((el) => (el.textContent || "").includes("冒烟任务一"));
        if (!card) return false;
        const list = card.querySelector('[data-testid="team-task-attempts"]');
        return list !== null && (list.textContent || "").includes("#1");
      })()`,
      "任务卡内出现尝试记录 #1",
      20000,
    );
    check("展开「查看尝试」后出现尝试记录（#1）", true);

    // 无负责人任务
    await page.fillInput('[data-testid="team-task-title"]', "待办任务二");
    await page.fillInput('[data-testid="team-task-description"]', "暂不指派");
    await page.selectValue('[data-testid="team-task-assignee"]', "");
    await page.click('[data-testid="team-task-create"]');
    await page.waitFor(
      `(() => {
        const card = Array.from(document.querySelectorAll('[data-testid="team-task-card"]')).find((el) => (el.textContent || "").includes("待办任务二"));
        return card !== undefined && (card.textContent || "").includes("就绪");
      })()`,
      "未指派任务「待办任务二」出现且状态为「就绪」",
      15000,
    );
    check("新建无负责人任务「待办任务二」状态为「就绪」", true);
    await sleep(1200);
    const stillReady = await page.cardText('[data-testid="team-task-card"]', "待办任务二");
    check("1.2 秒后「待办任务二」仍为「就绪」（未被 worker 自动执行）", (stillReady ?? "").includes("就绪"), (stillReady ?? "").slice(0, 80));

    await page.clickInCard('[data-testid="team-task-card"]', "待办任务二", "取消");
    await page.waitFor(
      `(() => {
        const card = Array.from(document.querySelectorAll('[data-testid="team-task-card"]')).find((el) => (el.textContent || "").includes("待办任务二"));
        return card !== undefined && (card.textContent || "").includes("已取消");
      })()`,
      "「待办任务二」状态变为「已取消」",
      15000,
    );
    check("点击「取消任务」后「待办任务二」变为「已取消」", true);

    // ------------------------------------------------------------------
    section("7. 团队暂停 / 恢复 / 归档");
    // ------------------------------------------------------------------
    await page.click('[data-testid="team-pause"]');
    await page.waitFor(
      `(document.querySelector('[data-testid="team-status"]')?.textContent || "").includes("已暂停") && document.querySelector('[data-testid="team-paused-hint"]') !== null`,
      "团队状态「已暂停」且提示条可见",
      15000,
    );
    check("暂停团队后状态「已暂停」且出现暂停提示条", true);

    await page.click('[data-testid="team-resume"]');
    await page.waitFor(
      `(document.querySelector('[data-testid="team-status"]')?.textContent || "").includes("进行中") && document.querySelector('[data-testid="team-paused-hint"]') === null`,
      "团队状态回到「进行中」且提示条消失",
      15000,
    );
    check("恢复团队后状态「进行中」且暂停提示条消失", true);

    await page.click('[data-testid="team-archive"]');
    await page.waitFor(
      `document.querySelector('[data-testid="team-archive-confirm"]') !== null`,
      "归档确认按钮出现",
      10000,
    );
    await page.click('[data-testid="team-archive-confirm"]');
    await page.waitFor(
      `(document.querySelector('[data-testid="team-status"]')?.textContent || "").includes("已归档") && document.querySelector('[data-testid="team-archived-hint"]') !== null`,
      "团队状态「已归档」且归档提示可见",
      20000,
    );
    check("归档团队后状态「已归档」且出现归档提示条", true);

    const archivedRes = await apiCall("GET", `/api/v1/teams/${teamId}`);
    const archivedTeam = archivedRes.json?.team ?? null;
    const archivedMembers = Array.isArray(archivedRes.json?.members) ? archivedRes.json.members : [];
    check(
      "GET /api/v1/teams/<id> 复核 status=archived 且成员全部 stopped",
      archivedTeam?.status === "archived" && archivedMembers.length > 0 && archivedMembers.every((m) => m.status === "stopped"),
      `team=${archivedTeam?.status} members=${archivedMembers.map((m) => m.status).join(",")}`,
    );

    // ------------------------------------------------------------------
    section("8. 事件流");
    // ------------------------------------------------------------------
    await page.click('[data-testid="team-tab-events"]');
    await page.waitFor(
      `document.querySelector('[data-testid="team-events-list"]') !== null`,
      "事件列表出现",
      15000,
    );
    const eventInfo = await page.evaluate(`(() => {
      const el = document.querySelector('[data-testid="team-events-list"]');
      if (!el) return { rows: 0, text: "" };
      return { rows: el.children.length, text: (el.textContent || "") };
    })()`);
    const typeHits = ["team.created", "message.created", "task.status"].filter((t) => eventInfo.text.includes(t));
    check(
      "事件列表 ≥ 8 行且包含至少两种关键事件类型",
      eventInfo.rows >= 8 && typeHits.length >= 2,
      `rows=${eventInfo.rows} hits=${typeHits.join(",")}`,
    );
    await page.click('[data-testid="team-events-refresh"]');
    await page.waitFor(
      `document.querySelector('[data-testid="team-events-list"]') !== null`,
      "刷新后事件列表仍存在",
      15000,
    );
    check("点击「刷新」后事件列表仍存在且无报错", true);

    // ------------------------------------------------------------------
    section("9. 刷新页面恢复");
    // ------------------------------------------------------------------
    await page.reloadAndWait(
      `document.body.innerText.includes("本地服务 · 已连接") && Array.from(document.querySelectorAll('[data-testid^="sidebar-team-"]')).some((el) => (el.textContent || "").includes(${JSON.stringify(TEAM_NAME)}))`,
      "刷新后侧栏团队区仍出现该团队",
      30000,
    );
    check("刷新页面后侧栏团队区仍出现「浏览器攻坚队」", true);
    await page.clickByText('[data-testid^="sidebar-team-"]', TEAM_NAME);
    await page.waitFor(`document.querySelector('[data-testid="team-workspace"]') !== null`, "刷新后团队工作区出现", 20000);
    const titleAfter = await page.selectorText('[data-testid="team-title"]');
    const statusAfter = await page.selectorText('[data-testid="team-status"]');
    const hintAfter = await page.evaluate(`document.querySelector('[data-testid="team-archived-hint"]') !== null`);
    check(
      "刷新后团队标题正确、状态「已归档」且归档提示可见",
      (titleAfter ?? "").includes(TEAM_NAME) && (statusAfter ?? "").includes("已归档") && hintAfter === true,
      `title=${titleAfter} status=${statusAfter} hint=${hintAfter}`,
    );

    const pageErrors = await page.evaluate(`Array.isArray(window.__nxcErrors) ? window.__nxcErrors : []`);
    check("页面无未捕获错误（error / unhandledrejection）", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`异常终止：${message}`);
    console.log(`\n  [FAIL] 团队交互测试异常终止：${error instanceof Error ? error.stack ?? message : message}`);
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

  section("10. 清理与守卫检查");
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

  console.log(`\n===== 团队交互测试 SUMMARY：PASS ${passed} / FAIL ${failures.length} =====`);
  if (failures.length > 0) {
    for (const failure of failures) console.log(`  - FAIL: ${failure}`);
    process.exitCode = 1;
  }
}

await main();
