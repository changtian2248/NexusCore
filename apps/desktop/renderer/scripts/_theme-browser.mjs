// 桌面同一条链路：生产构建 + 临时数据 + 桌面网关 + Chromium CDP。
// 所有子进程从属于本次前台测试，finally 等待退出。无需访问用户配置或账号。
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createGateway } from "../../gateway/server.mjs";
import { findBrowser, headlessBrowserArgs, killTree, processGroupOptions } from "./_e2e-helpers.mjs";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const runtimeDir = process.env.NEXUSCORE_TEST_RUNTIME_DIR || path.join(root, "apps/server");
const rendererDir = process.env.NEXUSCORE_TEST_RENDERER_DIR || path.join(root, "apps/desktop/renderer/dist");
const deadline = (ms, detail) => delay(ms, undefined, { ref: false }).then(() => { throw new Error(detail); });

export class Browser {
  errors = [];
  frames = new Map();
  listeners = new Map();
  #seq = 0;
  #pending = new Map();

  async start(profile, flags) {
    const binary = findBrowser();
    if (!binary) throw new Error("Set NEXUSCORE_BROWSER to a Chromium executable.");
    this.process = spawn(binary, [
      ...(process.env.NEXUSCORE_SHOW_WINDOW ? [] : ["--headless=new"]), ...headlessBrowserArgs(), "--disable-background-networking", "--disable-extensions",
      "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", "--window-size=1440,960",
      `--user-data-dir=${profile}`, ...flags, "about:blank",
    ], { stdio: ["ignore", "ignore", "pipe"], ...processGroupOptions() });
    let stderr = "";
    this.process.stderr.on("data", (line) => { stderr = (stderr + line).slice(-1200); });
    for (let i = 0; i < 200; i++) {
      if (this.process.exitCode !== null) break;
      try {
        const port = fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
        this.cdpUrl = "http://127.0.0.1:" + port;
        const list = await (await fetch(this.cdpUrl + "/json/list")).json();
        const page = list.find((t) => t.type === "page" && t.url === "about:blank");
        if (page) {
          this.socket = new WebSocket(page.webSocketDebuggerUrl);
          await once(this.socket, "open");
          break;
        }
      } catch { /* 等待 CDP 就绪 */ }
      await delay(75);
    }
    if (!this.socket) throw new Error("Could not start browser: " + stderr);
    this.socket.addEventListener("message", ({ data }) => {
      const m = JSON.parse(data);
      if (m.id) {
        const done = this.#pending.get(m.id);
        if (done) { done(m); this.#pending.delete(m.id); }
        return;
      }
      const params = m.params;
      if (m.method === "Runtime.exceptionThrown") this.errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
      if (m.method === "Runtime.executionContextCreated" && params.context.auxData?.isDefault) {
        this.frames.set(params.context.auxData.frameId, params.context.id);
      }
      if (m.method === "Runtime.executionContextsCleared") this.frames.clear();
      if (m.method === "Network.responseReceived" && params.response.status >= 400) {
        this.errors.push([params.response.status, new URL(params.response.url).pathname]);
      }
      for (const callback of this.listeners.get(m.method) ?? []) callback(params);
    });
    this.on("Target.attachedToTarget", ({ sessionId, targetInfo }) => {
      if (targetInfo.type === "iframe") this.frameSession = sessionId;
    });
    this.on("Target.detachedFromTarget", ({ sessionId }) => {
      if (sessionId === this.frameSession) this.frameSession = undefined;
    });
    await this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    for (const domain of ["Page", "Network", "Runtime"]) await this.send(domain + ".enable");
    await this.viewport(1440);
  }
  on(method, callback) {
    const events = this.listeners.get(method) ?? new Set();
    events.add(callback);
    this.listeners.set(method, events);
    return () => events.delete(callback);
  }
  send(method, params = {}, timeout = 20000, sessionId) {
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error("CDP timeout: " + method)); }, timeout);
      this.#pending.set(id, (m) => {
        clearTimeout(timer);
        if (m.error) reject(new Error(method + " " + m.error.message));
        else resolve(m.result);
      });
      this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  async eval(expression, contextId, sessionId) {
    const response = await this.send("Runtime.evaluate", { expression, contextId, awaitPromise: true, returnByValue: true }, 20000, sessionId);
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    return response.result?.value;
  }
  async frame(expression) {
    if (this.frameSession) return this.eval(expression, undefined, this.frameSession);
    const { frameTree } = await this.send("Page.getFrameTree");
    const id = this.frames.get(frameTree.childFrames?.[0]?.frame.id);
    if (!id) throw new Error("No UI pack execution context");
    return this.eval(expression, id);
  }
  async wait(expression, timeout = 15000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await this.eval(`Boolean(${expression})`)) return;
      await delay(20);
    }
    const state = await this.eval("document.body?.innerText.slice(0,360)");
    throw new Error("Timeout: " + expression + "\n" + state + "\n" + JSON.stringify(this.errors));
  }
  async click(selector) {
    const sel = JSON.stringify(selector);
    await this.wait(`document.querySelector(${sel})`);
    const { x, y } = await this.eval(`(() => {
      const el = document.querySelector(${sel});
      el.scrollIntoView({block:"nearest",behavior:"instant"});
      const r = el.getBoundingClientRect();
      return {x:r.left + r.width/2,y:r.top + r.height/2};
    })()`);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    }
  }
  async key(key, modifiers = 0) {
    const windowsVirtualKeyCode = { Tab: 9, Enter: 13, Escape: 27, ArrowRight: 39, End: 35, Home: 36, " ": 32 }[key] ?? key.toUpperCase().charCodeAt(0);
    for (const type of ["keyDown", "keyUp"]) await this.send("Input.dispatchKeyEvent", { type, key, windowsVirtualKeyCode, modifiers });
  }
  async viewport(width, height = 900) {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  }
  async shot(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const { data } = await this.send("Page.captureScreenshot", { format: "png", fromSurface: true });
    fs.writeFileSync(file, Buffer.from(data, "base64"));
  }
  async settle() {
    await this.eval("document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))");
  }
  async close() {
    if (!this.process || this.process.exitCode !== null) return;
    const exited = once(this.process, "exit");
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ id: ++this.#seq, method: "Browser.close" }));
      this.socket.close();
    }
    try { await Promise.race([exited, deadline(2500, "browser still open")]); }
    catch { killTree(this.process); await exited; }
  }
}

export async function testDesktop(run, { flags = [], setup, beforeOpen, beforeService, firstRun = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nxc-theme-"));
  const dataDir = path.join(dir, "data");
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, NEXUSCORE_DATA_DIR: dataDir };
  for (const key of ["NEXUSCORE_AUTH_TOKEN", "NEXUSCORE_PORT", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]) delete env[key];
  const cli = (...args) => JSON.parse(execFileSync(process.execPath,
    [path.join(runtimeDir, "dist/cli/main.js"), "--json", "--no-start", ...args],
    { cwd: dir, env, encoding: "utf8", timeout: 30000 }));
  let gateway, browser;
  const stop = async () => {
    try { await browser?.close(); } finally { await gateway?.close(); }
  };
  const open = async (first = false) => {
    const cold = first && beforeService;
    const release = path.join(dir, "service.start");
    const entry = path.join(dir, "delayed-service.mjs");
    if (cold) {
      // 只延迟槽位中的真实服务启动，不替换网络请求或响应。
      const runtime = pathToFileURL(path.join(runtimeDir, "dist/main.js")).href;
      fs.writeFileSync(entry, `import { existsSync } from "node:fs";
        import { setTimeout as delay } from "node:timers/promises";
        while (!existsSync(${JSON.stringify(release)})) await delay(30);
        await import(${JSON.stringify(runtime)});`);
    }
    gateway = createGateway({ rendererDir, runtimeDir, dataDir, ...(cold ? { runtimeEntry:entry } : {}), gatewayPort: 0, env, log: () => {} });
    await gateway.listen();
    for (let i = 0; !cold && !fs.existsSync(path.join(dataDir, "runtime/server.json")); i++) {
      if (i > 300) throw new Error("Server did not start");
      await delay(60);
    }
    if (first && !cold) {
      if (!firstRun) cli("onboarding", "dismiss");
      await setup?.(cli, dir);
    }
    browser = new Browser();
    await browser.start(path.join(dir, "profile"), flags);
    await beforeOpen?.(browser, first);
    // 单次引导仅在这个临时网关的生命周期内有效，URL 不进日志或测试产物。
    await browser.send("Page.navigate", { url: gateway.url + "/__desktop/bootstrap?token=" + gateway.bootstrapToken });
    if (cold) {
      await beforeService(browser);
      fs.writeFileSync(release,"");
    }
    await browser.wait("document.querySelector('.app-shell[data-phase=ready]') && document.querySelector('.host-root[data-bridge-status=ready]') && !document.querySelector('.host-overlay')");
    await browser.settle();
    return browser;
  };
  try {
    const initial = await open(true);
    return await run({ browser: initial, cli, dir, restart: async () => { await stop(); return open(); } });
  } finally {
    try { await stop(); } finally { fs.rmSync(dir, { force: true, recursive: true, maxRetries: 4 }); }
  }
}
