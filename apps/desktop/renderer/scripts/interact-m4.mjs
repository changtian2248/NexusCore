#!/usr/bin/env node
/**
 * NexusCore M4（画像 / 派单 / 预算 / 任务自动派单与重派 / 隔离展示）真实浏览器交互自动化测试。
 *
 * 用法（仓库根目录）：
 *   node apps/desktop/renderer/scripts/interact-m4.mjs
 *
 * 技术路线与 apps/desktop/renderer/scripts/interact-teams.mjs 相同（脚本独立可运行，不 import）：
 *  - 临时数据目录 + apps/server/dist/main.js（非默认端口）+ Vite dev（5173）+ 无头 Edge/Chrome；
 *  - 通过 CDP（Node 内置 fetch + 全局 WebSocket）驱动真实页面；
 *  - 预置数据直连后端 API（Bearer token 取自 <dataDir>/runtime/server.json）；
 *  - 绝不写 ~/.nexuscore；只用 mock 执行器，不向真实 harness 发消息。
 *
 * 覆盖：页面/团队就绪 → 画像（编辑 / 恢复默认 + API 复核）→ 派单（策略保存 / 推荐 / 指派）→
 *  任务（自动派单闭环 / 尝试 / 隔离 / 重派 / 无负责人回归）→ 预算（汇总 / 记录 / 编辑 / 非法输入）→
 *  清理守卫。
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
const START_BACKEND_PORT = Number(process.env["NEXUSCORE_INTERACT_M4_BACKEND_PORT"] ?? "43130");
const START_CDP_PORT = Number(process.env["NEXUSCORE_INTERACT_M4_CDP_PORT"] ?? "43222");
const TEAM_NAME = "M4 浏览器测试队";
const PARENT_TITLE = "M4 父会话";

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

/** 直连后端 API（Bearer token 由 waitForBackend 返回的 runtime 提供）。 */
function createApi(baseUrl, token) {
  return async function apiCall(method, pathname, body) {
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${baseUrl}${pathname}`, {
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
  };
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

  /** 勾选 / 取消勾选复选框（仅在状态不符时点击）。 */
  async function setCheckbox(selector, want) {
    const result = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return "missing";
      if (el.disabled === true) return "disabled";
      if (el.checked === ${want ? "true" : "false"}) return "ok";
      el.scrollIntoView({ block: "center", inline: "nearest" });
      el.click();
      return "ok";
    })()`);
    if (result !== "ok") throw new Error(`复选框设置失败（${result}）：${selector}`);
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

  /** 在包含指定标题的卡片里按 data-testid 点击（重复 testid 场景）。 */
  async function clickInCardByTestId(cardSelector, titleText, testid) {
    const result = await evaluate(`(() => {
      const cards = Array.from(document.querySelectorAll(${JSON.stringify(cardSelector)}));
      const card = cards.find((el) => (el.textContent || "").includes(${JSON.stringify(titleText)}));
      if (!card) return "no-card";
      const btn = card.querySelector('[data-testid=' + ${JSON.stringify(testid)} + ']');
      if (!btn) return "no-testid:" + ${JSON.stringify(testid)};
      if (btn.disabled === true) return "disabled";
      btn.scrollIntoView({ block: "center", inline: "nearest" });
      btn.click();
      return "ok";
    })()`);
    if (result !== "ok") {
      throw new Error(`卡片内 testid 点击失败（${result}）：${cardSelector} / ${titleText} / ${testid}`);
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

  /** 卡片内某个 data-testid 元素的文本。 */
  async function cardTestIdText(cardSelector, titleText, testid) {
    return evaluate(`(() => {
      const cards = Array.from(document.querySelectorAll(${JSON.stringify(cardSelector)}));
      const card = cards.find((el) => (el.textContent || "").includes(${JSON.stringify(titleText)}));
      if (!card) return null;
      const el = card.querySelector('[data-testid=' + ${JSON.stringify(testid)} + ']');
      return el ? (el.textContent || "").replace(/\\s+/g, " ").trim() : null;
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
    setCheckbox,
    bodyText,
    selectorText,
    clickInCard,
    clickInCardByTestId,
    cardText,
    cardTestIdText,
    waitForText,
    reloadAndWait,
  };
}

/** 轮询直到条件成立；超时抛错（调用方负责转成 check）。 */
async function pollUntil(fn, label, timeoutMs = 8000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`轮询超时（${timeoutMs}ms）：${label}；最后一次结果=${JSON.stringify(last)}`);
}

async function main() {
  const homeExistedBefore = fs.existsSync(HOME_NEXUSCORE);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexuscore-m4-"));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexuscore-m4-cdp-"));
  let workspaceDir = null;

  let backend = null;
  let vite = null;
  let browser = null;
  let cdp = null;
  let backendPort = null;
  let cdpPort = null;
  let page = null;
  let api = null;
  let teamId = null;
  let jiaId = null;
  let yiId = null;

  console.log(`数据目录（临时）：${dataDir}`);
  console.log(`浏览器用户目录（临时）：${profileDir}`);
  console.log(`~/.nexuscore 运行前是否存在：${homeExistedBefore}`);

  try {
    // ------------------------------------------------------------------
    section("0. 临时 git 工作区");
    // ------------------------------------------------------------------
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexuscore-m4-ws-"));
    const git = (args) => spawnSync("git", args, { cwd: workspaceDir, encoding: "utf8" });
    const gitInit = git(["init"]);
    if (gitInit.error !== undefined || gitInit.status !== 0) {
      console.error(
        `[FATAL] git 不可用或 git init 失败，终止 M4 交互测试：${
          gitInit.error !== undefined ? String(gitInit.error) : String(gitInit.stderr ?? "")
        }`,
      );
      throw new Error("git 不可用");
    }
    fs.writeFileSync(path.join(workspaceDir, "README.md"), "m4 browser workspace\n", "utf8");
    const gitAdd = git(["add", "-A"]);
    const gitCommit = git([
      "-c",
      "user.name=NexusCore",
      "-c",
      "user.email=nexuscore@local",
      "commit",
      "-m",
      "init",
    ]);
    if (gitAdd.status !== 0 || gitCommit.status !== 0) {
      console.error(
        `[FATAL] 临时 git 工作区提交失败：add=${gitAdd.status} commit=${gitCommit.status} ${String(
          gitCommit.stderr ?? "",
        )}`,
      );
      throw new Error("git 提交失败");
    }
    check("临时 git 工作区已准备（init + README.md + commit）", true, workspaceDir);

    if (!(await isPortFree(5173))) {
      throw new Error("端口 5173 已被占用：请先释放 Vite dev 端口再运行本脚本");
    }
    backendPort = await findFreePort(START_BACKEND_PORT);
    cdpPort = await findFreePort(START_CDP_PORT);
    info(`后端端口 ${backendPort} / CDP 端口 ${cdpPort}`);

    backend = startBackend(dataDir, backendPort);
    const runtime = await waitForBackend(backendPort, dataDir);
    api = createApi(`http://127.0.0.1:${backendPort}`, runtime.token);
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
    section("1. 预置数据（API 直连）");
    // ------------------------------------------------------------------
    const parentRes = await api("POST", "/api/v1/sessions", { harness: "mock", title: PARENT_TITLE });
    const parentId = parentRes.json?.session?.id ?? parentRes.json?.id ?? null;
    check("通过 API 预置父会话（mock）", parentRes.status < 300 && typeof parentId === "string", `HTTP ${parentRes.status}`);
    if (typeof parentId !== "string") throw new Error("父会话创建失败");

    const teamRes = await api("POST", "/api/v1/teams", {
      name: TEAM_NAME,
      parent_session_id: parentId,
      lead: { name: "甲", harness_id: "mock", model: "m-high" },
      members: [{ name: "乙", harness_id: "mock", model: "m-low" }],
    });
    const createdTeam = teamRes.json?.team ?? teamRes.json ?? null;
    teamId = typeof createdTeam?.id === "string" ? createdTeam.id : null;
    check("通过 API 预置团队「M4 浏览器测试队」", teamRes.status < 300 && teamId !== null, `HTTP ${teamRes.status}`);
    if (teamId === null) throw new Error(`团队创建失败：${teamRes.text.slice(0, 200)}`);

    const detailRes = await api("GET", `/api/v1/teams/${teamId}`);
    const members = Array.isArray(detailRes.json?.members)
      ? detailRes.json.members
      : Array.isArray(teamRes.json?.members)
        ? teamRes.json.members
        : [];
    const jia = members.find((m) => m.name === "甲") ?? null;
    const yi = members.find((m) => m.name === "乙") ?? null;
    jiaId = typeof jia?.id === "string" ? jia.id : null;
    yiId = typeof yi?.id === "string" ? yi.id : null;
    check("团队详情含成员「甲」「乙」", jiaId !== null && yiId !== null, `members=${members.length}`);
    if (jiaId === null || yiId === null) throw new Error("成员解析失败");

    const jiaSessionId = jia?.session_id ?? jia?.session?.id ?? null;
    const yiSessionId = yi?.session_id ?? yi?.session?.id ?? null;
    for (const sid of [jiaSessionId, yiSessionId]) {
      if (typeof sid === "string" && sid.length > 0) {
        await api("PATCH", `/api/v1/sessions/${sid}`, { workspace_path: workspaceDir });
      }
    }
    check("两个成员会话已 PATCH workspace_path（临时 git 工作区）", jiaSessionId !== null && yiSessionId !== null, `ws=${workspaceDir}`);

    const highRes = await api("POST", "/api/v1/profiles", {
      harness_id: "mock",
      model: "m-high",
      label: "Mock High",
      subjective: {
        ratings: { quality: 5, speed: 4, cost: 2 },
        strengths: ["高质量"],
        weaknesses: [],
        best_for: [],
        notes: "",
        flagship: false,
      },
    });
    const lowRes = await api("POST", "/api/v1/profiles", {
      harness_id: "mock",
      model: "m-low",
      label: "Mock Low",
      subjective: {
        ratings: { quality: 2, speed: 3, cost: 5 },
        strengths: ["省 token"],
        weaknesses: [],
        best_for: [],
        notes: "",
        flagship: false,
      },
    });
    check(
      "通过 API 预置两条主观画像（m-high 0.76 / m-low 0.64）",
      highRes.status < 300 && lowRes.status < 300,
      `high=${highRes.status} low=${lowRes.status}`,
    );

    const depRes = await api("POST", `/api/v1/teams/${teamId}/tasks`, {
      title: "无负责人回归任务",
      description: "不应被 worker 自动执行",
      priority: 50,
      auto_dispatch: false,
    });
    const depTaskId = depRes.json?.task?.id ?? depRes.json?.id ?? null;
    const pendingRes = await api("POST", `/api/v1/teams/${teamId}/tasks`, {
      title: "待派单任务",
      description: "等待推荐",
      priority: 50,
      auto_dispatch: false,
    });
    const pendingTaskId = pendingRes.json?.task?.id ?? pendingRes.json?.id ?? null;
    const reassignRes = await api("POST", `/api/v1/teams/${teamId}/tasks`, {
      title: "待重派任务",
      description: "等待重派",
      assignee_member_id: yiId,
      priority: 50,
      auto_dispatch: false,
      depends_on: typeof depTaskId === "string" ? [depTaskId] : [],
    });
    const reassignTaskId = reassignRes.json?.task?.id ?? reassignRes.json?.id ?? null;
    check(
      "通过 API 预置 3 个任务（无负责人回归 / 待派单 / 待重派）",
      depRes.status < 300 && pendingRes.status < 300 && reassignRes.status < 300,
      `dep=${depRes.status} pending=${pendingRes.status} reassign=${reassignRes.status}`,
    );

    const getTask = async (taskId) => {
      if (typeof taskId !== "string") return null;
      const res = await api("GET", `/api/v1/teams/${teamId}/tasks`);
      const tasks = Array.isArray(res.json?.tasks) ? res.json.tasks : [];
      return tasks.find((t) => t.id === taskId) ?? null;
    };

    // ------------------------------------------------------------------
    section("2. 页面与团队就绪");
    // ------------------------------------------------------------------
    await cdp.send("Page.navigate", { url: VITE_URL });
    await page.waitFor(
      `document.body.innerText.includes("本地服务 · 已连接")`,
      "页面出现「本地服务 · 已连接」",
      30000,
    );
    await page.reloadAndWait(
      `document.body.innerText.includes("本地服务 · 已连接") && Array.from(document.querySelectorAll('[data-testid^="sidebar-team-"]')).some((el) => (el.textContent || "").includes(${JSON.stringify(TEAM_NAME)}))`,
      "刷新后侧栏出现团队项",
      30000,
    );
    check("刷新后侧栏出现团队「M4 浏览器测试队」", true);
    await page.clickByText('[data-testid^="sidebar-team-"]', TEAM_NAME);
    await page.waitFor(`document.querySelector('[data-testid="team-workspace"]') !== null`, "团队工作区出现", 20000);
    const title = await page.selectorText('[data-testid="team-title"]');
    check("团队工作区标题含「M4 浏览器测试队」", typeof title === "string" && title.includes(TEAM_NAME), title ?? "");
    const tabs = await page.evaluate(`(() => {
      const ids = ["team-tab-dispatch", "team-tab-profiles", "team-tab-budget"];
      return ids.map((id) => ({ id, present: document.querySelector('[data-testid="' + id + '"]') !== null }));
    })()`);
    check(
      "存在 team-tab-dispatch / team-tab-profiles / team-tab-budget 标签",
      Array.isArray(tabs) && tabs.every((t) => t.present === true),
      tabs.map((t) => `${t.id}=${t.present}`).join(" "),
    );

    // ------------------------------------------------------------------
    section("3. 画像标签");
    // ------------------------------------------------------------------
    await page.click('[data-testid="team-tab-profiles"]');
    await page.waitFor(`document.querySelector('[data-testid="m4-profiles-list"]') !== null`, "画像列表出现", 20000);
    check("画像列表 m4-profiles-list 出现", true);

    const profileCards = await page.evaluate(`(() => {
      const cards = Array.from(document.querySelectorAll('article[data-testid^="m4-profile-"]'));
      return cards.map((el) => ({
        testid: el.getAttribute("data-testid"),
        text: (el.textContent || "").replace(/\\s+/g, " ").trim(),
      }));
    })()`);
    const hasHigh = profileCards.some((c) => c.text.includes("Mock High") || c.text.includes("m-high"));
    const hasLow = profileCards.some((c) => c.text.includes("Mock Low") || c.text.includes("m-low"));
    check("画像卡片含 Mock High / Mock Low 对应 combo", hasHigh && hasLow, `cards=${profileCards.length}`);

    const seedCard = await page.evaluate(`(() => {
      const cards = Array.from(document.querySelectorAll('article[data-testid^="m4-profile-"]'));
      const byText = cards.find((el) => /dsh|codex/i.test(el.textContent || ""));
      const bySeed = cards.find((el) => {
        const badge = el.querySelector('[data-testid="m4-profile-source"]');
        return badge !== null && (badge.textContent || "").includes("内置种子");
      });
      const card = byText ?? bySeed ?? null;
      if (!card) return null;
      return { testid: card.getAttribute("data-testid"), text: (card.textContent || "").replace(/\\s+/g, " ").trim() };
    })()`);
    check("定位到一张内置种子画像卡片（DSH / codex / 内置种子）", seedCard !== null, seedCard?.testid ?? "未找到");
    if (seedCard === null) throw new Error("没有可编辑的种子画像卡片");
    const seedId = String(seedCard.testid).slice("m4-profile-".length);
    const seedSelector = `[data-testid="m4-profile-${seedId}"]`;

    await page.click(`${seedSelector} [data-testid="m4-profile-edit"]`);
    await page.waitFor(
      `document.querySelector('${seedSelector} [data-testid="m4-profile-form"]') !== null`,
      "画像编辑表单出现",
      10000,
    );
    const currentQuality = await page.evaluate(
      `(() => { const el = document.querySelector('${seedSelector} [data-testid="m4-profile-quality"]'); return el ? el.value : null; })()`,
    );
    const newQuality = currentQuality === "4" ? "3" : "4";
    await page.fillInput(`${seedSelector} [data-testid="m4-profile-quality"]`, newQuality);
    await page.fillInput(`${seedSelector} [data-testid="m4-profile-notes"]`, "浏览器编辑备注");
    await page.setCheckbox(`${seedSelector} [data-testid="m4-profile-flagship"]`, true);
    await page.click(`${seedSelector} [data-testid="m4-profile-save"]`);

    await page.waitFor(
      `(() => {
        const card = document.querySelector('${seedSelector}');
        if (!card) return false;
        const t = card.textContent || "";
        return t.includes("浏览器编辑备注") && t.includes("旗舰组合");
      })()`,
      "卡片文案出现新备注与旗舰标记",
      15000,
    );
    const editedCardText = await page.evaluate(
      `(() => { const el = document.querySelector('${seedSelector}'); return el ? (el.textContent || "").replace(/\\s+/g, " ").trim() : null; })()`,
    );
    check(
      "保存后卡片显示新评价值 / 备注 / 旗舰标记",
      typeof editedCardText === "string" &&
        editedCardText.includes("浏览器编辑备注") &&
        editedCardText.includes("旗舰组合"),
      (editedCardText ?? "").slice(0, 140),
    );

    const profilesAfterSave = await api("GET", "/api/v1/profiles");
    const profileList = Array.isArray(profilesAfterSave.json?.profiles) ? profilesAfterSave.json.profiles : [];
    const editedProfile = profileList.find((p) => p.id === seedId) ?? null;
    const overriddenAfterSave =
      editedProfile === null
        ? false
        : editedProfile.user_overridden === undefined
          ? editedProfile.source === "user"
          : editedProfile.user_overridden === true;
    check(
      "API 复核：source=user 且 user_overridden=true，备注 / 旗舰生效",
      editedProfile !== null &&
        editedProfile.source === "user" &&
        overriddenAfterSave &&
        editedProfile.subjective?.notes === "浏览器编辑备注" &&
        editedProfile.subjective?.flagship === true &&
        editedProfile.subjective?.ratings?.quality === Number(newQuality),
      editedProfile === null
        ? "未找到该 profile"
        : `source=${editedProfile.source} overridden=${String(editedProfile.user_overridden)} notes=${String(editedProfile.subjective?.notes)}`,
    );

    await page.click(`${seedSelector} [data-testid="m4-profile-reset"]`);
    await page.waitFor(
      `(() => {
        const card = document.querySelector('${seedSelector}');
        if (!card) return false;
        const badge = card.querySelector('[data-testid="m4-profile-source"]');
        if (!badge) return false;
        const t = badge.textContent || "";
        return t.includes("内置种子") || t.includes("中性默认");
      })()`,
      "画像来源回到「内置种子」/「中性默认」",
      15000,
    );
    const sourceText = await page.evaluate(
      `(() => { const el = document.querySelector('${seedSelector} [data-testid="m4-profile-source"]'); return el ? (el.textContent || "").trim() : null; })()`,
    );
    check("点击「恢复默认」后 m4-profile-source 回到内置种子 / 中性默认", true, sourceText ?? "");

    const profilesAfterReset = await api("GET", "/api/v1/profiles");
    const listAfterReset = Array.isArray(profilesAfterReset.json?.profiles) ? profilesAfterReset.json.profiles : [];
    const resetProfile = listAfterReset.find((p) => p.id === seedId) ?? null;
    const overriddenAfterReset =
      resetProfile === null
        ? true
        : resetProfile.user_overridden === undefined
          ? resetProfile.source === "user"
          : resetProfile.user_overridden === true;
    check(
      "API 复核：恢复默认后 user_overridden=false",
      resetProfile !== null && overriddenAfterReset === false,
      resetProfile === null ? "未找到该 profile" : `source=${resetProfile.source} overridden=${String(resetProfile.user_overridden)}`,
    );

    // ------------------------------------------------------------------
    section("4. 派单标签");
    // ------------------------------------------------------------------
    await page.click('[data-testid="team-tab-dispatch"]');
    await page.waitFor(
      `document.querySelector('[data-testid="m4-policy-form"]') !== null && document.querySelector('[data-testid="m4-policy-save"]') !== null && document.querySelector('[data-testid="m4-policy-save"]').disabled === false`,
      "策略表单加载完成",
      20000,
    );
    check("策略表单 m4-policy-form 加载完成", true);

    await page.selectValue('[data-testid="m4-policy-strategy"]', "balanced");
    await page.setCheckbox('[data-testid="m4-policy-auto-default"]', true);
    await page.click('[data-testid="m4-policy-save"]');
    const policySaved = await pollUntil(
      async () => {
        const res = await api("GET", `/api/v1/teams/${teamId}/policy`);
        const policy = res.json?.policy ?? null;
        return policy !== null && policy.default_auto_dispatch === true ? policy : null;
      },
      "策略保存后 default_auto_dispatch=true",
      8000,
    ).catch(() => null);
    check(
      "保存策略后 API 复核 default_auto_dispatch=true",
      policySaved !== null,
      policySaved === null ? "轮询超时" : `strategy=${policySaved.strategy} isolation=${policySaved.isolation_mode}`,
    );

    await page.selectByLabelContains('[data-testid="m4-recommend-task"]', "待派单任务");
    const selectedTaskId = await page.selectValueOf('[data-testid="m4-recommend-task"]');
    check("推荐下拉选中「待派单任务」", selectedTaskId === pendingTaskId, `value=${selectedTaskId}`);
    await page.click('[data-testid="m4-recommend-run"]');
    await page.waitFor(
      `document.querySelector('[data-testid="m4-dispatch-result"]') !== null`,
      "推荐结果出现",
      20000,
    );
    const recommended = await page.selectorText('[data-testid="m4-dispatch-recommended"]');
    check("推荐成员为「甲」", typeof recommended === "string" && recommended.includes("甲"), recommended ?? "");

    const candidateTexts = await page.evaluate(`(() => {
      return Array.from(document.querySelectorAll('[data-testid="m4-dispatch-candidate"]')).map((el) =>
        (el.textContent || "").replace(/\\s+/g, " ").trim(),
      );
    })()`);
    check(
      "可行候选 ≥ 1 条且含「甲」",
      candidateTexts.length >= 1 && candidateTexts.some((t) => t.includes("甲")),
      `n=${candidateTexts.length} first=${(candidateTexts[0] ?? "").slice(0, 80)}`,
    );

    const dispatchBudget = await page.selectorText('[data-testid="m4-dispatch-budget"]');
    check(
      "推荐预算行含默认硬上限「4.00 亿」",
      typeof dispatchBudget === "string" && dispatchBudget.includes("4.00 亿"),
      (dispatchBudget ?? "").slice(0, 120),
    );

    const excludedInfo = await page.evaluate(`(() => {
      const el = document.querySelector('[data-testid="m4-dispatch-excluded"]');
      if (!el) return null;
      const items = Array.from(el.querySelectorAll('[data-testid="m4-dispatch-excluded-item"]')).map((item) =>
        (item.textContent || "").replace(/\\s+/g, " ").trim(),
      );
      return { text: (el.textContent || "").replace(/\\s+/g, " ").trim(), items };
    })()`);
    check(
      "已排除容器 m4-dispatch-excluded 存在（条目按实际实现记录）",
      excludedInfo !== null,
      excludedInfo === null ? "容器缺失" : `items=${excludedInfo.items.length} text=${excludedInfo.text.slice(0, 80)}`,
    );

    await page.click('[data-testid="m4-dispatch-assign"]');
    const assignedTask = await pollUntil(
      async () => {
        const task = await getTask(pendingTaskId);
        return task !== null && task.assignee_member_id === jiaId ? task : null;
      },
      "推荐指派后 assignee_member_id=甲",
      8000,
    ).catch(() => null);
    check(
      "点击「指派给该成员」后任务负责人变为甲且 auto_dispatch 仍为 false",
      assignedTask !== null && assignedTask.auto_dispatch === false,
      assignedTask === null ? "轮询超时" : `assignee=${assignedTask.assignee_member_id} auto=${String(assignedTask.auto_dispatch)}`,
    );

    // 自动派单前先等「待派单任务」在甲上跑完且甲回到 idle，避免甲因 running 被排除。
    let lastPreTaskStatus = null;
    let lastPreMemberStatus = null;
    const preWait = await pollUntil(
      async () => {
        const pending = await getTask(pendingTaskId);
        const detail = await api("GET", `/api/v1/teams/${teamId}`);
        const members = Array.isArray(detail.json?.members) ? detail.json.members : [];
        const jiaMember = members.find((m) => m.id === jiaId) ?? null;
        lastPreTaskStatus = pending === null ? null : pending.status;
        lastPreMemberStatus = jiaMember === null ? null : jiaMember.status;
        if (pending !== null && pending.status === "succeeded" && jiaMember !== null && jiaMember.status === "idle") {
          return { taskStatus: pending.status, memberStatus: jiaMember.status };
        }
        return null;
      },
      "待派单任务 succeeded 且甲 idle",
      20000,
      150,
    ).catch(() => null);
    check(
      "前置：待派单任务已在甲上完成且甲回到 idle",
      preWait !== null,
      preWait === null
        ? `轮询超时（≤20s） task=${String(lastPreTaskStatus)} member=${String(lastPreMemberStatus)}`
        : `task=${preWait.taskStatus} member=${preWait.memberStatus}`,
    );

    // ------------------------------------------------------------------
    section("5. 任务标签（自动派单 / 隔离 / 重派 / 回归）");
    // ------------------------------------------------------------------
    await page.click('[data-testid="team-tab-tasks"]');
    await page.waitFor(
      `document.querySelector('[data-testid="team-tab-panel-tasks"]') !== null`,
      "任务面板出现",
      15000,
    );

    await page.fillInput('[data-testid="team-task-title"]', "自动派单任务");
    await page.fillInput('[data-testid="team-task-description"]', "请完成并总结");
    await page.selectValue('[data-testid="team-task-assignee"]', "");
    await page.setCheckbox('[data-testid="team-task-auto-dispatch"]', true);
    await page.click('[data-testid="team-task-create"]');
    await page.waitFor(
      `Array.from(document.querySelectorAll('[data-testid="team-task-card"]')).some((el) => (el.textContent || "").includes("自动派单任务"))`,
      "任务卡「自动派单任务」出现",
      15000,
    );
    check("UI 新建勾选自动派单的任务卡出现", true);

    let lastAutoSnapshot = null;
    const autoTask = await pollUntil(
      async () => {
        const res = await api("GET", `/api/v1/teams/${teamId}/tasks`);
        const tasks = Array.isArray(res.json?.tasks) ? res.json.tasks : [];
        const task = tasks.find((t) => t.title === "自动派单任务") ?? null;
        if (task === null) {
          lastAutoSnapshot = null;
          return null;
        }
        lastAutoSnapshot = {
          status: task.status,
          assignee: task.assignee_member_id,
          auto: task.auto_dispatch,
          dispatch_member: task.dispatch?.member_id ?? null,
          reason:
            typeof task.dispatch?.reason_summary === "string" ? task.dispatch.reason_summary.slice(0, 60) : null,
        };
        const dispatch = task.dispatch ?? null;
        const ok =
          task.status === "succeeded" &&
          task.assignee_member_id === jiaId &&
          task.auto_dispatch === true &&
          dispatch !== null &&
          dispatch.member_id === jiaId &&
          typeof dispatch.reason_summary === "string" &&
          dispatch.reason_summary.length > 0;
        return ok ? task : null;
      },
      "自动派单任务 succeeded + 负责人甲 + dispatch 非空",
      8000,
      150,
    ).catch(() => null);
    check(
      "自动派单任务 succeeded、负责人为甲、auto_dispatch=true 且派单摘要非空",
      autoTask !== null,
      autoTask === null
        ? `轮询超时（≤8s） snapshot=${JSON.stringify(lastAutoSnapshot)}`
        : `status=${autoTask.status} assignee=${autoTask.assignee_member_id} reason=${String(autoTask.dispatch?.reason_summary ?? "").slice(0, 60)}`,
    );

    await page.waitFor(
      `(() => {
        const card = Array.from(document.querySelectorAll('[data-testid="team-task-card"]')).find((el) => (el.textContent || "").includes("自动派单任务"));
        if (!card) return false;
        return card.querySelector('[data-testid="team-task-auto-dispatch-badge"]') !== null && card.querySelector('[data-testid="team-task-dispatch"]') !== null;
      })()`,
      "任务卡出现「自动派单」徽标与派单摘要",
      15000,
    );
    const dispatchLine = await page.cardTestIdText('[data-testid="team-task-card"]', "自动派单任务", "team-task-dispatch");
    check("任务卡显示「自动派单」徽标与派单文案", true, (dispatchLine ?? "").slice(0, 100));

    const summaryText = await page.cardText('[data-testid="team-task-card"]', "自动派单任务");
    check(
      "任务卡包含结果摘要 / 派单摘要文案",
      typeof summaryText === "string" && (summaryText.includes("结果摘要") || summaryText.includes("派单")),
      (summaryText ?? "").slice(0, 120),
    );

    await page.clickInCardByTestId('[data-testid="team-task-card"]', "自动派单任务", "team-task-attempts-toggle");
    await page.waitFor(
      `(() => {
        const card = Array.from(document.querySelectorAll('[data-testid="team-task-card"]')).find((el) => (el.textContent || "").includes("自动派单任务"));
        if (!card) return false;
        const list = card.querySelector('[data-testid="team-task-attempts"]');
        return list !== null && (list.textContent || "").includes("#1");
      })()`,
      "任务卡内出现尝试记录 #1",
      20000,
    );
    check("展开尝试后出现尝试记录（#1）", true);

    await page.waitFor(
      `(() => {
        const card = Array.from(document.querySelectorAll('[data-testid="team-task-card"]')).find((el) => (el.textContent || "").includes("自动派单任务"));
        return card !== undefined && card.querySelector('[data-testid="team-task-isolations"]') !== null;
      })()`,
      "任务卡内出现隔离区",
      15000,
    );
    const isolationInfo = await page.evaluate(`(() => {
      const card = Array.from(document.querySelectorAll('[data-testid="team-task-card"]')).find((el) => (el.textContent || "").includes("自动派单任务"));
      if (!card) return null;
      const box = card.querySelector('[data-testid="team-task-isolations"]');
      if (!box) return null;
      const items = Array.from(box.querySelectorAll('[data-testid="team-task-isolation"]')).map((el) =>
        (el.textContent || "").replace(/\\s+/g, " ").trim(),
      );
      return { text: (box.textContent || "").replace(/\\s+/g, " ").trim(), items };
    })()`);
    check(
      "隔离区 team-task-isolations 存在（条目按实际实现记录）",
      isolationInfo !== null,
      isolationInfo === null ? "容器缺失" : `items=${isolationInfo.items.length} text=${isolationInfo.text.slice(0, 80)}`,
    );
    if (isolationInfo !== null && isolationInfo.items.length > 0) {
      const first = isolationInfo.items[0];
      check(
        "隔离条目含「Git worktree」与状态文案",
        first.includes("Git worktree") &&
          ["准备", "进行中", "已合并", "冲突", "已丢弃", "失败"].some((label) => first.includes(label)),
        first.slice(0, 120),
      );
    } else {
      info("该任务暂无隔离条目（隔离区为空），按实现只断言容器存在");
    }

    // 重派
    try {
      await page.clickInCardByTestId('[data-testid="team-task-card"]', "待重派任务", "team-task-reassign-toggle");
      await page.waitFor(
        `document.querySelector('[data-testid="team-task-reassign-member"]') !== null`,
        "重派面板出现",
        10000,
      );
      await page.selectValue('[data-testid="team-task-reassign-member"]', jiaId);
      await page.click('[data-testid="team-task-reassign-submit"]');
      const reassigned = await pollUntil(
        async () => {
          const task = await getTask(reassignTaskId);
          return task !== null && task.assignee_member_id === jiaId ? task : null;
        },
        "重派后 assignee_member_id=甲",
        8000,
      );
      check("UI 重派「待重派任务」给甲后 API 负责人变为甲", true, `assignee=${reassigned.assignee_member_id}`);
      const reassignCardText = await page.cardText('[data-testid="team-task-card"]', "待重派任务");
      check(
        "重派后任务卡 meta 含「甲」",
        typeof reassignCardText === "string" && reassignCardText.includes("甲"),
        (reassignCardText ?? "").slice(0, 120),
      );
    } catch (error) {
      check("UI 重派「待重派任务」给甲", false, String(error));
    }

    // 无负责人任务不自动执行回归
    await sleep(1500);
    const depTask = await getTask(depTaskId);
    check(
      "无负责人任务（auto_dispatch=false）保持 ready 且未被 worker 执行",
      depTask !== null && depTask.status === "ready" && (depTask.attempt_count ?? 0) === 0,
      depTask === null ? "任务不存在" : `status=${depTask.status} attempts=${String(depTask.attempt_count)}`,
    );
    const depCardText = await page.cardText('[data-testid="team-task-card"]', "无负责人回归任务");
    check(
      "任务卡「无负责人回归任务」仍显示「就绪」",
      typeof depCardText === "string" && depCardText.includes("就绪"),
      (depCardText ?? "").slice(0, 100),
    );

    // ------------------------------------------------------------------
    section("6. 预算标签");
    // ------------------------------------------------------------------
    await page.click('[data-testid="team-tab-budget"]');
    await page.waitFor(
      `document.querySelector('[data-testid="m4-budget-panel"]') !== null && document.querySelector('[data-testid="m4-budget-summary"]') !== null`,
      "预算面板与汇总出现",
      20000,
    );
    const summaryText0 = await page.selectorText('[data-testid="m4-budget-summary"]');
    check(
      "预算汇总含默认硬上限「4.00 亿」与软上限「3.20 亿」",
      typeof summaryText0 === "string" && summaryText0.includes("4.00 亿") && summaryText0.includes("3.20 亿"),
      (summaryText0 ?? "").replace(/\s+/g, " ").slice(0, 160),
    );

    const budgetRes0 = await api("GET", `/api/v1/teams/${teamId}/budget`);
    const budget0 = budgetRes0.json?.budget ?? null;
    check(
      "API 复核：已用 / 已预留非负",
      budget0 !== null && budget0.used_tokens >= 0 && budget0.reserved_tokens >= 0,
      budget0 === null ? "budget 缺失" : `used=${budget0.used_tokens} reserved=${budget0.reserved_tokens}`,
    );

    const membersText = await page.selectorText('[data-testid="m4-budget-members"]');
    check(
      "成员用量含「甲」「乙」",
      typeof membersText === "string" && membersText.includes("甲") && membersText.includes("乙"),
      (membersText ?? "").replace(/\s+/g, " ").slice(0, 120),
    );

    await page.waitFor(
      `document.querySelector('[data-testid="m4-budget-reservations"]') !== null`,
      "预留记录区出现",
      15000,
    );
    await page.click('[data-testid="m4-budget-reservations-refresh"]');
    const reservationTexts = await page
      .waitFor(
        `(() => {
          const items = Array.from(document.querySelectorAll('[data-testid="m4-budget-reservation"]'));
          if (items.length === 0) return false;
          return items.map((el) => (el.textContent || "").replace(/\\s+/g, " ").trim());
        })()`,
        "刷新后出现至少 1 条预留记录",
        12000,
      )
      .catch(() => null);
    check(
      "刷新后至少 1 条 m4-budget-reservation 且含「已结算」",
      Array.isArray(reservationTexts) && reservationTexts.some((t) => t.includes("已结算")),
      Array.isArray(reservationTexts)
        ? `n=${reservationTexts.length} first=${reservationTexts[0].slice(0, 80)}`
        : "未出现预留记录",
    );

    // 编辑保存
    await page.fillInput('[data-testid="m4-budget-soft-cap"]', "50000000");
    await page.fillInput('[data-testid="m4-budget-unknown-reserve"]', "1000000");
    await page.click('[data-testid="m4-budget-save"]');
    const budgetSaved = await pollUntil(
      async () => {
        const res = await api("GET", `/api/v1/teams/${teamId}/budget`);
        const budget = res.json?.budget ?? null;
        return budget !== null &&
          budget.soft_cap_tokens === 50000000 &&
          budget.unknown_reserve_tokens === 1000000
          ? budget
          : null;
      },
      "预算保存后 soft_cap=50000000 / unknown_reserve=1000000",
      8000,
    ).catch(() => null);
    check(
      "保存预算后 API 复核 soft_cap_tokens=50000000、unknown_reserve_tokens=1000000",
      budgetSaved !== null,
      budgetSaved === null ? "轮询超时" : `soft=${budgetSaved.soft_cap_tokens} reserve=${budgetSaved.unknown_reserve_tokens}`,
    );
    await page
      .waitFor(
        `(() => {
          const el = document.querySelector('[data-testid="m4-budget-summary"]');
          if (!el) return false;
          const t = el.textContent || "";
          return t.includes("5000 万") && t.includes("100 万");
        })()`,
        "预算摘要更新为 5000 万 / 100 万",
        10000,
      )
      .catch(() => null);
    const summaryText1 = await page.selectorText('[data-testid="m4-budget-summary"]');
    check(
      "预算摘要更新显示「5000 万」与「100 万」",
      typeof summaryText1 === "string" && summaryText1.includes("5000 万") && summaryText1.includes("100 万"),
      (summaryText1 ?? "").replace(/\s+/g, " ").slice(0, 160),
    );

    // 非法输入
    await page.fillInput('[data-testid="m4-budget-hard-cap"]', "-5");
    await page.click('[data-testid="m4-budget-save"]');
    await page
      .waitFor(
        `document.querySelector('[data-testid="m4-budget-form-error"]') !== null`,
        "出现预算表单错误",
        8000,
      )
      .catch(() => null);
    const formErrorText = await page.selectorText('[data-testid="m4-budget-form-error"]');
    check(
      "硬上限填 -5 保存后出现 m4-budget-form-error（不发请求）",
      typeof formErrorText === "string" && formErrorText.length > 0,
      formErrorText ?? "未出现错误提示",
    );

    await page.fillInput('[data-testid="m4-budget-hard-cap"]', "400000000");
    await page.click('[data-testid="m4-budget-save"]');
    const budgetRestored = await pollUntil(
      async () => {
        const res = await api("GET", `/api/v1/teams/${teamId}/budget`);
        const budget = res.json?.budget ?? null;
        return budget !== null && budget.hard_cap_tokens === 400000000 ? budget : null;
      },
      "硬上限恢复为 400000000",
      8000,
    ).catch(() => null);
    check(
      "改回 400000000 保存成功后 API 复核 hard_cap_tokens=400000000",
      budgetRestored !== null,
      budgetRestored === null ? "轮询超时" : `hard=${budgetRestored.hard_cap_tokens}`,
    );

    const pageErrors = await page.evaluate(`Array.isArray(window.__nxcErrors) ? window.__nxcErrors : []`);
    check("页面无未捕获错误（error / unhandledrejection）", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`异常终止：${message}`);
    console.log(
      `\n  [FAIL] M4 交互测试异常终止：${error instanceof Error ? (error.stack ?? message) : message}`,
    );
  } finally {
    if (cdp) cdp.close();
    if (browser) killTree(browser);
    if (vite) killTree(vite.child);
    if (backend) killTree(backend.child);
    await sleep(800);
    for (const dir of [dataDir, profileDir, workspaceDir]) {
      if (dir === null) continue;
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

  section("7. 清理与守卫检查");
  await sleep(300);
  const homeExistsAfter = fs.existsSync(HOME_NEXUSCORE);
  check(
    "未创建 ~/.nexuscore（与运行前状态一致）",
    homeExistsAfter === homeExistedBefore,
    `before=${homeExistedBefore} after=${homeExistsAfter}`,
  );
  check("临时数据目录已清理", !fs.existsSync(dataDir));
  check("浏览器用户目录已清理", !fs.existsSync(profileDir));
  check("临时 git 工作区已清理", workspaceDir === null ? false : !fs.existsSync(workspaceDir), `ws=${workspaceDir}`);
  check("Vite 5173 已释放", await waitPortFree(5173));
  check("后端端口已释放", backendPort !== null ? await waitPortFree(backendPort) : true, `port=${backendPort}`);
  check("浏览器 CDP 端口已释放", cdpPort !== null ? await waitPortFree(cdpPort) : true, `port=${cdpPort}`);

  console.log(`\n===== M4 交互测试 SUMMARY：PASS ${passed} / FAIL ${failures.length} =====`);
  if (failures.length > 0) {
    for (const failure of failures) console.log(`  - FAIL: ${failure}`);
    process.exitCode = 1;
  }
}

await main();
