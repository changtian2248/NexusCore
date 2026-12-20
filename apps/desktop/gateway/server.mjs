#!/usr/bin/env node
// NexusCore 本地同源网关（零依赖 ESM，Node >= 24，仅使用 node:* 内置模块）。
//
// 职责：
//  1. 对 WebView 提供同源静态界面（renderer dist）与 /api/*、/ws 反向代理；
//  2. 本地模式：每次请求现读 <dataDir>/runtime/server.json，向上游注入 Authorization: Bearer <token>
//     与 WS 的 token=<token>；浏览器 / WebView 永远拿不到本地 runtime token
//     （与 apps/desktop/renderer/vite.config.ts 的代理口径一致）；
//     远程模式：按 <dataDir>/remote.json 或 NEXUSCORE_REMOTE_URL / NEXUSCORE_REMOTE_TOKEN
//     直连远程 Runtime（HTTPS/WSS 或 HTTP/WS），同样由网关注入远程 token，且不启动 runtime 子进程；
//  3. 本地模式可选拉起并看护本地 runtime 子进程，退出时只终止自己启动的子进程。

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";

const HOST = "127.0.0.1";
const LOCAL_UNAVAILABLE_CODE = "NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE";
const UNAVAILABLE_MESSAGE = "未连接到本地服务";
const UNAVAILABLE_HINT =
  "请确认 NexusCore 本地运行时已启动（runtime/server.json 存在）；界面会自动重试。";
const REMOTE_UNAVAILABLE_HINT =
  "无法连接远程 NexusCore 服务，请检查远程地址、网络与 TLS 证书配置（remote.json / NEXUSCORE_REMOTE_URL）；界面会自动重试。";
// 远程模式连接超时（仅约束建立连接阶段，不截断已建立的长连接/流式响应）。
const REMOTE_CONNECT_TIMEOUT_MS = 15000;

/** 静态资源 MIME 表（与工单口径一致；未知扩展名回退 application/octet-stream）。 */
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".map": "application/json",
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

// 仅用于进程退出时的同步兜底：登记本进程启动的 runtime 子进程，退出时只杀自己启动的。
const activeChildren = new Set();
let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const child of activeChildren) {
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) continue;
      if (process.platform === "win32") {
        try {
          spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
        } catch {
          // 退出阶段尽力而为。
        }
      } else {
        try {
          child.kill();
        } catch {
          // 同上。
        }
      }
    }
    activeChildren.clear();
  });
}

/** 原子写 JSON：写同目录临时文件后 rename（调用方保证目录已存在）。 */
function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // Windows 上 chmod 只影响只读位，尽力即可。
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 清理临时文件失败不掩盖原始错误。
    }
    throw err;
  }
}

/** 发送纯文本响应（带安全头与 no-store）。HEAD 请求不带 body。 */
function sendText(res, status, text, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded) return;
  const body = `${text}\n`;
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  if (res.req?.method === "HEAD") res.end();
  else res.end(body);
}

/**
 * 上游不可用时的 502 错误信封（与 renderer/vite.config.ts 同码同文案）。
 * 本地模式保持原有 message/hint/details 不变；远程模式沿用同一 code 以便前端兼容，
 * 仅把 hint 指向远程排查并把 details 标为 { upstream: "remote" }。
 */
function sendUnavailable(res, upstreamKind = "local") {
  if (res.headersSent || res.writableEnded) {
    res.destroy();
    return;
  }
  const remote = upstreamKind === "remote";
  const body = JSON.stringify({
    error: {
      code: LOCAL_UNAVAILABLE_CODE,
      message: UNAVAILABLE_MESSAGE,
      hint: remote ? REMOTE_UNAVAILABLE_HINT : UNAVAILABLE_HINT,
      details: remote ? { upstream: "remote" } : {},
    },
  });
  res.writeHead(502, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
  });
  res.end(body);
}

/**
 * 重写 WS 升级目标：保留原 query（如 after_seq），删除客户端传入的所有 token，
 * 末尾补一份 token=<token>（URL encode）。
 */
function rewriteWsPath(pathname, search, token) {
  const rawQuery = search.startsWith("?") ? search.slice(1) : search;
  const kept = [];
  for (const part of rawQuery.split("&")) {
    if (part === "") continue;
    const eq = part.indexOf("=");
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    let key = rawKey;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, " "));
    } catch {
      // 非法转义时按原文比较。
    }
    if (key === "token") continue;
    kept.push(part);
  }
  kept.push(`token=${encodeURIComponent(token)}`);
  return `${pathname}?${kept.join("&")}`;
}

/**
 * 解析并校验远程上游 URL：只允许 http:/https:，规整为 origin + 可选路径前缀（去掉末尾 `/`）。
 * 出错信息不回显原始 URL / token，避免把误填进 URL 的凭据写进日志。
 */
function parseRemoteUrl(raw, sourceLabel) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error(`${sourceLabel} 非法：必须是非空字符串`);
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`${sourceLabel} 非法：无法解析为 URL（仅支持 http:// 或 https:// 地址）`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `${sourceLabel} 非法：协议仅支持 http: 或 https:（实际为 ${parsed.protocol}）`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`${sourceLabel} 非法：URL 中不得包含用户名或密码`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(`${sourceLabel} 非法：URL 中不得包含查询串或片段`);
  }
  if (parsed.hostname === "") {
    throw new Error(`${sourceLabel} 非法：缺少主机名`);
  }
  const secure = parsed.protocol === "https:";
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const port = parsed.port !== "" ? Number(parsed.port) : secure ? 443 : 80;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`${sourceLabel} 非法：端口无效`);
  }
  // URL.pathname 对根路径为 "/"，去掉末尾所有 "/" 后得到空串或 "/prefix" 形式的前缀。
  const pathPrefix = parsed.pathname.replace(/\/+$/, "");
  return {
    protocol: parsed.protocol,
    host,
    port,
    // Host 头使用 hostname[:port]（URL.host：默认端口省略、IPv6 带方括号）。
    hostHeader: parsed.host,
    origin: parsed.origin,
    pathPrefix,
    url: `${parsed.origin}${pathPrefix}`,
  };
}

/**
 * 解析远程配置。优先级：options > 环境变量 > <dataDir>/remote.json。
 * - forceLocal 为 true 时完全忽略远程配置（测试用）；
 * - remote.json 存在但读取 / JSON / 字段非法 → 抛错（不静默回退本地模式）；
 * - 有远程地址但 token 为空，或有 token 但缺地址 → 抛错。
 */
function resolveRemoteConfig({ options, env, dataDir, log }) {
  if (options.forceLocal === true) return null;

  const remoteFile = path.join(dataDir, "remote.json");
  let fileConfig = null;
  let fileRaw;
  try {
    fileRaw = fs.readFileSync(remoteFile, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      fileRaw = null;
    } else {
      throw new Error(
        `读取 remote.json 失败（${remoteFile}）：${err?.message ?? String(err)}`,
      );
    }
  }
  if (fileRaw !== null) {
    let parsed;
    try {
      parsed = JSON.parse(fileRaw);
    } catch {
      throw new Error(`remote.json 不是合法 JSON（${remoteFile}）`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`remote.json 顶层必须是 JSON 对象（${remoteFile}）`);
    }
    if (typeof parsed.url !== "string" || parsed.url.trim() === "") {
      throw new Error(`remote.json 缺少合法的 url 字段（${remoteFile}）`);
    }
    if (typeof parsed.token !== "string" || parsed.token.trim() === "") {
      throw new Error(`remote.json 缺少合法的 token 字段（${remoteFile}）`);
    }
    if (parsed.insecure !== undefined && typeof parsed.insecure !== "boolean") {
      throw new Error(`remote.json 的 insecure 字段必须是布尔值（${remoteFile}）`);
    }
    // 先校验 url 形态：remote.json 存在即严格校验，无论是否被环境变量覆盖。
    parseRemoteUrl(parsed.url, "remote.json 的 url");
    fileConfig = {
      url: parsed.url.trim(),
      token: parsed.token.trim(),
      insecure: parsed.insecure === true,
    };
  }

  if (options.remoteUrl !== undefined && options.remoteUrl !== null) {
    if (typeof options.remoteUrl !== "string") {
      throw new Error("options.remoteUrl 必须是字符串");
    }
  }
  if (options.remoteToken !== undefined && options.remoteToken !== null) {
    if (typeof options.remoteToken !== "string") {
      throw new Error("options.remoteToken 必须是字符串");
    }
  }
  const optionUrl = typeof options.remoteUrl === "string" ? options.remoteUrl.trim() : "";
  const optionToken =
    typeof options.remoteToken === "string" ? options.remoteToken.trim() : "";
  const envUrl =
    typeof env.NEXUSCORE_REMOTE_URL === "string" ? env.NEXUSCORE_REMOTE_URL.trim() : "";
  const envToken =
    typeof env.NEXUSCORE_REMOTE_TOKEN === "string" ? env.NEXUSCORE_REMOTE_TOKEN.trim() : "";

  const anySignal =
    fileConfig !== null ||
    optionUrl !== "" ||
    optionToken !== "" ||
    envUrl !== "" ||
    envToken !== "";
  if (!anySignal) return null;

  const urlRaw =
    optionUrl || envUrl || (fileConfig !== null ? fileConfig.url : "");
  const tokenRaw =
    optionToken || envToken || (fileConfig !== null ? fileConfig.token : "");

  if (urlRaw === "") {
    throw new Error(
      "已配置远程 token 但缺少远程地址：请设置 NEXUSCORE_REMOTE_URL（或在 remote.json 中提供 url）",
    );
  }
  if (tokenRaw === "") {
    throw new Error(
      "已设置远程地址但缺少远程 token：请设置 NEXUSCORE_REMOTE_TOKEN（或在 remote.json 中提供 token）",
    );
  }
  const sourceLabel = optionUrl
    ? "options.remoteUrl"
    : envUrl
      ? "NEXUSCORE_REMOTE_URL"
      : "remote.json 的 url";
  const target = parseRemoteUrl(urlRaw, sourceLabel);

  // insecure：options.remoteInsecure > 环境变量（"1" | "true"）> remote.json。
  let insecure = fileConfig !== null ? fileConfig.insecure : false;
  const envInsecure =
    typeof env.NEXUSCORE_REMOTE_INSECURE === "string"
      ? env.NEXUSCORE_REMOTE_INSECURE.trim().toLowerCase()
      : "";
  if (envInsecure !== "") {
    insecure = envInsecure === "1" || envInsecure === "true";
  }
  if (options.remoteInsecure !== undefined && options.remoteInsecure !== null) {
    insecure = Boolean(options.remoteInsecure);
  }
  if (insecure) {
    log(
      "[gateway] 警告：已启用 NEXUSCORE_REMOTE_INSECURE，将跳过远程 TLS 证书校验（仅限可信内网自签场景）",
    );
  }

  return {
    url: target.url,
    origin: target.origin,
    protocol: target.protocol,
    host: target.host,
    port: target.port,
    hostHeader: target.hostHeader,
    pathPrefix: target.pathPrefix,
    token: tokenRaw,
    insecure,
  };
}

/** 解析配置：options 优先，其次环境变量（options.env 可覆盖 process.env，便于测试）。 */
function resolveOptions(options = {}) {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const baseEnv = { ...process.env, ...(options.env ?? {}) };

  const pick = (value, envValue, fallback) => {
    if (value !== undefined && value !== null && value !== "") return value;
    if (typeof envValue === "string" && envValue.trim() !== "") return envValue;
    return fallback;
  };

  const log =
    typeof options.log === "function"
      ? options.log
      : (line) => {
          process.stderr.write(`${line}\n`);
        };

  const dataDirRaw = pick(
    options.dataDir,
    baseEnv.NEXUSCORE_DATA_DIR,
    path.join(os.homedir(), ".nexuscore"),
  );
  const rendererDirRaw = pick(
    options.rendererDir,
    baseEnv.NEXUSCORE_RENDERER_DIR,
    path.join(moduleDir, "..", "renderer"),
  );
  const runtimeDirRaw = pick(options.runtimeDir, baseEnv.NEXUSCORE_RUNTIME_DIR, undefined);
  const runtimeEntryRaw = pick(
    options.runtimeEntry,
    baseEnv.NEXUSCORE_RUNTIME_ENTRY,
    runtimeDirRaw !== undefined ? path.join(runtimeDirRaw, "dist", "main.js") : undefined,
  );
  const gatewayPortRaw = pick(options.gatewayPort, baseEnv.NEXUSCORE_GATEWAY_PORT, "0");
  const gatewayPort = Number(gatewayPortRaw === "" ? "0" : gatewayPortRaw);
  if (!Number.isInteger(gatewayPort) || gatewayPort < 0 || gatewayPort > 65535) {
    throw new Error(`NEXUSCORE_GATEWAY_PORT 非法：${gatewayPortRaw}`);
  }
  const nodeExeRaw = pick(options.nodeExe, baseEnv.NEXUSCORE_NODE_EXE, process.execPath);
  const dataDir = path.resolve(dataDirRaw);

  // 远程模式：存在合法远程配置时直连远程上游，不 spawn 本地 runtime 子进程（忽略 runtimeDir）。
  const remote = resolveRemoteConfig({ options, env: baseEnv, dataDir, log });
  const remoteMode = remote !== null;
  if (remoteMode) {
    log(
      `[gateway] remote mode：上游 ${remote.origin}${remote.pathPrefix}（不启动本地 runtime 子进程）`,
    );
    if (runtimeDirRaw !== undefined || options.spawnRuntime === true) {
      log(
        "[gateway] remote mode：已忽略 NEXUSCORE_RUNTIME_DIR / NEXUSCORE_RUNTIME_ENTRY / spawnRuntime",
      );
    }
  }
  const spawnRuntime = remoteMode
    ? false
    : options.spawnRuntime !== undefined
      ? Boolean(options.spawnRuntime)
      : runtimeDirRaw !== undefined;

  return {
    baseEnv,
    dataDir,
    rendererDir: path.resolve(rendererDirRaw),
    runtimeDir: runtimeDirRaw !== undefined ? path.resolve(runtimeDirRaw) : undefined,
    runtimeEntry: runtimeEntryRaw !== undefined ? path.resolve(runtimeEntryRaw) : undefined,
    gatewayPort,
    spawnRuntime,
    nodeExe: nodeExeRaw,
    log,
    remote,
    mode: remoteMode ? "remote" : "local",
    gatewayFile: path.join(dataDir, "runtime", "gateway.json"),
    serverFile: path.join(dataDir, "runtime", "server.json"),
  };
}

/**
 * 创建网关实例（不监听端口）。
 * 返回 { server, url, port, listen(), close() }；startGateway 是其“创建并监听”的便捷包装。
 */
export function createGateway(options = {}) {
  const cfg = resolveOptions(options);
  const { log } = cfg;

  let child = null;
  let childExited = false;
  let listening = false;
  let actualPort = null;
  let url = null;
  let closePromise = null;

  /** 当前活动的 WS 隧道（网关 close 时统一断开）。 */
  const tunnels = new Set();

  /** 每次调用现读 runtime/server.json；缺失 / 损坏 / 字段非法返回 null（本地模式保留不动）。 */
  function readRuntime() {
    try {
      const raw = fs.readFileSync(cfg.serverFile, "utf8");
      const parsed = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null) return null;
      const port = parsed.port;
      const token = parsed.token;
      if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535) {
        return null;
      }
      if (typeof token !== "string" || token.length === 0) return null;
      return { port, token };
    } catch {
      return null;
    }
  }

  /**
   * 解析当前上游目标：
   *  - 远程模式：{ kind: "remote", protocol, host, port, hostHeader, pathPrefix, token, insecure }；
   *  - 本地模式：{ kind: "local", host, port, hostHeader, pathPrefix, token }（现读 server.json）；
   *  - 本地 server.json 不可用时返回 null。
   */
  function resolveUpstream() {
    if (cfg.remote !== null) {
      return {
        kind: "remote",
        protocol: cfg.remote.protocol,
        host: cfg.remote.host,
        port: cfg.remote.port,
        hostHeader: cfg.remote.hostHeader,
        pathPrefix: cfg.remote.pathPrefix,
        token: cfg.remote.token,
        insecure: cfg.remote.insecure,
      };
    }
    const runtime = readRuntime();
    if (runtime === null) return null;
    return {
      kind: "local",
      host: HOST,
      port: runtime.port,
      hostHeader: `${HOST}:${runtime.port}`,
      pathPrefix: "",
      token: runtime.token,
      insecure: false,
    };
  }

  // ---------- runtime 子进程托管 ----------

  function forwardChildStream(stream, label) {
    if (!stream) return;
    let buffer = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line !== "") log(`${label} ${line}`);
      }
    });
    stream.on("end", () => {
      if (buffer !== "") {
        log(`${label} ${buffer}`);
        buffer = "";
      }
    });
    stream.on("error", () => {});
  }

  function startRuntime() {
    // 远程模式不启动 runtime 子进程（resolveOptions 已强制 spawnRuntime=false，这里再兜底一次）。
    if (!cfg.spawnRuntime || cfg.remote !== null) return;
    if (!cfg.runtimeEntry) {
      throw new Error("启动本地 runtime 需要 runtimeDir 或 runtimeEntry");
    }
    installExitHook();
    // 子进程环境：显式注入 dataDir/host/port；NEXUSCORE_AUTH_TOKEN 必须移除，让 runtime 自行生成 token。
    const childEnv = { ...cfg.baseEnv };
    delete childEnv.NEXUSCORE_AUTH_TOKEN;
    childEnv.NEXUSCORE_DATA_DIR = cfg.dataDir;
    childEnv.NEXUSCORE_HOST = HOST;
    const externalPort = cfg.baseEnv.NEXUSCORE_PORT;
    childEnv.NEXUSCORE_PORT =
      typeof externalPort === "string" && externalPort !== "" ? externalPort : "0";

    childExited = false;
    const spawned = spawn(cfg.nodeExe, [cfg.runtimeEntry], {
      cwd: cfg.runtimeDir ?? process.cwd(),
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child = spawned;
    activeChildren.add(spawned);
    forwardChildStream(spawned.stdout, "[runtime]");
    forwardChildStream(spawned.stderr, "[runtime]");
    spawned.on("error", (err) => {
      childExited = true;
      activeChildren.delete(spawned);
      log(`[gateway] 启动本地 runtime 失败：${err.message}`);
    });
    spawned.on("exit", (code, signal) => {
      childExited = true;
      activeChildren.delete(spawned);
      log(`[gateway] 本地 runtime 已退出（code=${code ?? "null"}, signal=${signal ?? "null"}）`);
    });
  }

  /** 终止自己启动的 runtime 子进程并等待其退出（幂等）。 */
  async function stopRuntime() {
    const target = child;
    if (!target || childExited || target.exitCode !== null || target.signalCode !== null) return;
    const exited = new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      // 兜底超时，避免异常情况下阻塞网关退出。
      const timer = setTimeout(done, 3000);
      timer.unref?.();
      target.once("exit", done);
    });
    if (process.platform === "win32" && target.pid !== undefined) {
      // 仅针对自己启动的子进程 PID；不经 shell，杀整棵子进程树。
      try {
        spawnSync("taskkill", ["/PID", String(target.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        // 下面 child.kill() 兜底。
      }
    } else if (target.pid !== undefined) {
      // 非 Windows：先发送 SIGTERM。
      try {
        target.kill("SIGTERM");
      } catch {
        // 忽略。
      }
    }
    if (target.exitCode === null && target.signalCode === null) {
      try {
        target.kill();
      } catch {
        // 忽略。
      }
    }
    await exited;
  }

  // ---------- 静态文件 ----------

  function serveStatic(req, res, pathname) {
    if (pathname === "/") {
      res.writeHead(302, {
        Location: "/host.html",
        "Cache-Control": "no-store",
        ...SECURITY_HEADERS,
      });
      res.end();
      return;
    }

    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      sendText(res, 400, "Bad Request");
      return;
    }
    // 空字节 / 反斜杠（Windows 分隔符）/ 任意 .. 段一律拒绝，绝不拼出越界路径。
    if (decoded.includes("\0") || decoded.includes("\\")) {
      sendText(res, 400, "Bad Request");
      return;
    }
    if (decoded.split("/").some((segment) => segment === "..")) {
      sendText(res, 400, "Bad Request");
      return;
    }

    let relative;
    let isAsset = false;
    if (decoded === "/host.html") {
      relative = "host.html";
    } else if (decoded === "/index.html") {
      relative = "index.html";
    } else if (decoded.startsWith("/assets/") && decoded.length > "/assets/".length) {
      relative = decoded.slice(1);
      isAsset = true;
    } else {
      sendText(res, 404, "Not Found");
      return;
    }

    let root;
    try {
      root = fs.realpathSync(cfg.rendererDir);
    } catch {
      sendText(res, 404, "Not Found");
      return;
    }
    const candidate = path.resolve(root, relative);
    if (candidate !== root && !candidate.startsWith(root + path.sep)) {
      sendText(res, 404, "Not Found");
      return;
    }
    let real;
    try {
      // realpath 解析符号链接：越出 rendererDir 的符号链接会被下面的前缀检查拒绝。
      real = fs.realpathSync(candidate);
    } catch {
      sendText(res, 404, "Not Found");
      return;
    }
    if (!real.startsWith(root + path.sep)) {
      sendText(res, 404, "Not Found");
      return;
    }
    let stat;
    try {
      stat = fs.statSync(real);
    } catch {
      sendText(res, 404, "Not Found");
      return;
    }
    // 目录不列出、非普通文件一律 404。
    if (!stat.isFile()) {
      sendText(res, 404, "Not Found");
      return;
    }

    const ext = path.extname(real).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const cacheControl =
      ext === ".html" ? "no-store" : isAsset ? "public, max-age=31536000, immutable" : "no-store";
    const headers = {
      "Content-Type": contentType,
      "Content-Length": stat.size,
      "Cache-Control": cacheControl,
      ...SECURITY_HEADERS,
    };
    if (req.method === "HEAD") {
      res.writeHead(200, headers);
      res.end();
      return;
    }
    res.writeHead(200, headers);
    const stream = fs.createReadStream(real);
    stream.on("error", () => {
      res.destroy();
    });
    res.on("close", () => {
      stream.destroy();
    });
    stream.pipe(res);
  }

  // ---------- HTTP /api/* 反向代理 ----------

  function proxyHttp(req, res, forwardPath) {
    // 本地模式现读 server.json（跟随 runtime 重启/换端口/换 token）；远程模式用固定远程配置。
    const upstream = resolveUpstream();
    if (upstream === null) {
      sendUnavailable(res, cfg.remote !== null ? "remote" : "local");
      return;
    }
    const upstreamKind = upstream.kind;

    const headers = { ...req.headers };
    // 删除客户端伪造的凭据与逐跳头，由网关重建。
    delete headers["authorization"];
    delete headers["host"];
    delete headers["connection"];
    delete headers["keep-alive"];
    delete headers["proxy-connection"];
    delete headers["transfer-encoding"];
    delete headers["upgrade"];
    headers["authorization"] = `Bearer ${upstream.token}`;
    // 本地保持 Host: 127.0.0.1:<port>；远程为远程主机 hostname[:port]。
    headers["host"] = upstream.hostHeader;

    let proxyReq;
    try {
      if (upstreamKind === "remote") {
        const requestOptions = {
          host: upstream.host,
          port: upstream.port,
          method: req.method,
          path: `${upstream.pathPrefix}${forwardPath}`,
          headers,
          // 每次新建短连接，退出时不留 keep-alive 句柄。
          agent: false,
        };
        if (upstream.protocol === "https:") {
          requestOptions.rejectUnauthorized = !upstream.insecure;
          proxyReq = https.request(requestOptions);
        } else {
          proxyReq = http.request(requestOptions);
        }
      } else {
        proxyReq = http.request({
          host: HOST,
          port: upstream.port,
          method: req.method,
          path: forwardPath,
          headers,
          // 每次新建短连接：runtime 换端口不会复用旧 socket，退出时也不留 keep-alive 句柄。
          agent: false,
        });
      }
    } catch {
      sendUnavailable(res, upstreamKind);
      return;
    }

    // 远程模式：仅对“建立连接”阶段加 15s 超时（避免长连接/流式响应被空闲超时截断）。
    let connectTimer = null;
    if (upstreamKind === "remote") {
      const clearConnectTimer = () => {
        if (connectTimer !== null) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };
      connectTimer = setTimeout(() => {
        proxyReq.destroy(new Error("remote upstream connect timeout"));
      }, REMOTE_CONNECT_TIMEOUT_MS);
      connectTimer.unref?.();
      proxyReq.on("socket", (sock) => {
        if (!sock.connecting) {
          clearConnectTimer();
          return;
        }
        sock.once("connect", clearConnectTimer);
        sock.once("secureConnect", clearConnectTimer);
        sock.once("close", clearConnectTimer);
      });
      proxyReq.on("response", clearConnectTimer);
      proxyReq.on("error", clearConnectTimer);
    }

    proxyReq.on("response", (proxyRes) => {
      if (res.headersSent || res.writableEnded) {
        proxyRes.destroy();
        return;
      }
      const responseHeaders = { ...proxyRes.headers };
      delete responseHeaders["connection"];
      delete responseHeaders["keep-alive"];
      delete responseHeaders["proxy-connection"];
      delete responseHeaders["transfer-encoding"];
      delete responseHeaders["upgrade"];
      const status = proxyRes.statusCode ?? 502;
      if (typeof proxyRes.statusMessage === "string" && proxyRes.statusMessage !== "") {
        res.writeHead(status, proxyRes.statusMessage, responseHeaders);
      } else {
        res.writeHead(status, responseHeaders);
      }
      proxyRes.on("error", () => {
        res.destroy();
      });
      proxyRes.pipe(res);
    });

    proxyReq.on("error", () => {
      if (!res.headersSent) sendUnavailable(res, upstreamKind);
      else res.destroy();
    });
    req.on("error", () => {
      proxyReq.destroy();
    });
    res.on("close", () => {
      if (!res.writableEnded) proxyReq.destroy();
    });

    // 流式管道请求体，不缓冲。
    req.pipe(proxyReq);
  }

  // ---------- WS /ws 反向代理（HTTP upgrade 原样隧道） ----------

  function handleUpgrade(req, socket, head) {
    socket.on("error", () => {});

    let parsed;
    try {
      parsed = new URL(req.url ?? "/", `http://${HOST}`);
    } catch {
      socket.destroy();
      return;
    }
    if (parsed.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    const upstreamTarget = resolveUpstream();
    if (upstreamTarget === null) {
      socket.destroy();
      return;
    }

    // 目标 path 仍由 rewriteWsPath 保留 after_seq 并只补一份 token；远程模式可带路径前缀。
    const targetPath = `${upstreamTarget.pathPrefix}${rewriteWsPath(
      parsed.pathname,
      parsed.search,
      upstreamTarget.token,
    )}`;
    // 重写请求行与 Host，保留其余升级头（Connection/Upgrade/Sec-WebSocket-* 等）。
    // 本地保持 Host: 127.0.0.1:<port>；远程为远程主机 hostname[:port]。
    const lines = [`GET ${targetPath} HTTP/1.1`, `Host: ${upstreamTarget.hostHeader}`];
    const rawHeaders = req.rawHeaders;
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      const name = rawHeaders[i];
      const lower = name.toLowerCase();
      if (lower === "host" || lower === "proxy-connection") continue;
      lines.push(`${name}: ${rawHeaders[i + 1]}`);
    }
    const requestHead = `${lines.join("\r\n")}\r\n\r\n`;

    const isTls = upstreamTarget.kind === "remote" && upstreamTarget.protocol === "https:";
    let upstream;
    if (isTls) {
      // wss: 直接 TLS 到远程主机；insecure=true 时跳过证书校验（默认严格校验）。
      const tlsOptions = {
        host: upstreamTarget.host,
        port: upstreamTarget.port || 443,
        rejectUnauthorized: !upstreamTarget.insecure,
      };
      // SNI 只对域名设置（IP 地址不允许作为 servername，避免 Node 弃用告警）。
      if (net.isIP(upstreamTarget.host) === 0) tlsOptions.servername = upstreamTarget.host;
      upstream = tls.connect(tlsOptions);
    } else if (upstreamTarget.kind === "remote") {
      upstream = net.connect({ host: upstreamTarget.host, port: upstreamTarget.port });
    } else {
      upstream = net.connect({ host: HOST, port: upstreamTarget.port });
    }
    const tunnel = { client: socket, upstream };
    tunnels.add(tunnel);
    let closed = false;

    const abortBoth = () => {
      if (closed) return;
      closed = true;
      tunnels.delete(tunnel);
      socket.destroy();
      upstream.destroy();
    };

    const startTunnel = () => {
      if (closed) return;
      upstream.setNoDelay(true);
      upstream.write(requestHead);
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    };
    // TLS 必须等握手完成（secureConnect）再写升级请求；明文 TCP 用 connect。
    if (isTls) upstream.once("secureConnect", startTunnel);
    else upstream.once("connect", startTunnel);

    upstream.on("error", abortBoth);
    socket.on("error", abortBoth);

    // 一侧正常关闭：先让 pipe 的 end 把已收数据冲刷给另一侧，再兜底销毁。
    upstream.on("close", () => {
      tunnels.delete(tunnel);
      if (closed) return;
      closed = true;
      if (socket.destroyed) return;
      const timer = setTimeout(() => socket.destroy(), 1000);
      timer.unref?.();
      socket.once("close", () => clearTimeout(timer));
      socket.end();
    });
    socket.on("close", () => {
      tunnels.delete(tunnel);
      if (closed) return;
      closed = true;
      upstream.destroy();
    });
  }

  // ---------- HTTP server 分发 ----------

  const server = http.createServer((req, res) => {
    try {
      const rawUrl = req.url ?? "/";
      let parsed;
      try {
        parsed = new URL(rawUrl, `http://${HOST}`);
      } catch {
        sendText(res, 400, "Bad Request");
        return;
      }
      const pathname = parsed.pathname;
      if (pathname === "/api" || pathname.startsWith("/api/")) {
        // /api/* 支持所有方法，始终代理，不回落静态文件。
        proxyHttp(req, res, `${pathname}${parsed.search}`);
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendText(res, 405, "Method Not Allowed", { Allow: "GET, HEAD" });
        return;
      }
      serveStatic(req, res, pathname);
    } catch (err) {
      log(`[gateway] 请求处理异常：${err?.message ?? String(err)}`);
      if (!res.headersSent) sendText(res, 500, "Internal Server Error");
      else res.destroy();
    }
  });
  server.on("upgrade", handleUpgrade);
  server.on("clientError", (_err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    else socket.destroy();
  });

  function writeGatewayFile() {
    const runtimePid =
      child && child.pid !== undefined && child.exitCode === null && child.signalCode === null
        ? child.pid
        : null;
    fs.mkdirSync(path.dirname(cfg.gatewayFile), { recursive: true });
    const info = {
      host: HOST,
      port: actualPort,
      url,
      pid: process.pid,
      runtime_pid: runtimePid,
      started_at: new Date().toISOString(),
      // 本地模式写 mode: "local"（原有字段不变）；远程模式额外写 remote_url，绝不写 token。
      mode: cfg.mode,
    };
    if (cfg.remote !== null) info.remote_url = cfg.remote.origin;
    writeJsonAtomic(cfg.gatewayFile, info);
  }

  async function listen() {
    if (listening) return { url, port: actualPort };
    if (closePromise) throw new Error("gateway 已关闭，不能再次 listen");
    startRuntime();
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(cfg.gatewayPort, HOST);
      });
    } catch (err) {
      await stopRuntime();
      throw err;
    }
    listening = true;
    const address = server.address();
    actualPort =
      address !== null && typeof address === "object" ? address.port : cfg.gatewayPort;
    url = `http://${HOST}:${actualPort}`;
    writeGatewayFile();
    log(`nexuscore gateway listening on ${url}`);
    return { url, port: actualPort };
  }

  /** 关闭 HTTP server、全部 WS 隧道与 runtime 子进程；幂等。 */
  function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      for (const tunnel of tunnels) {
        try {
          tunnel.client.destroy();
        } catch {
          // 忽略。
        }
        try {
          tunnel.upstream.destroy();
        } catch {
          // 忽略。
        }
      }
      tunnels.clear();
      if (listening) {
        await new Promise((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        });
        listening = false;
      }
      await stopRuntime();
    })();
    return closePromise;
  }

  return {
    server,
    get url() {
      return url;
    },
    get port() {
      return actualPort;
    },
    get dataDir() {
      return cfg.dataDir;
    },
    get rendererDir() {
      return cfg.rendererDir;
    },
    get mode() {
      return cfg.mode;
    },
    listen,
    close,
  };
}

/** 创建并启动网关，返回 { url, port, mode, close() }。 */
export async function startGateway(options = {}) {
  const gateway = createGateway(options);
  await gateway.listen();
  return {
    url: gateway.url,
    port: gateway.port,
    mode: gateway.mode,
    close: () => gateway.close(),
  };
}

// ---------- 直接运行入口 ----------

async function main() {
  let gateway;
  try {
    gateway = await startGateway({});
  } catch (err) {
    process.stderr.write(`nexuscore gateway 启动失败：${err?.message ?? String(err)}\n`);
    process.exit(1);
    return;
  }
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    gateway
      .close()
      .catch((err) => {
        process.stderr.write(`nexuscore gateway 关闭异常：${err?.message ?? String(err)}\n`);
      })
      .finally(() => {
        process.exit(0);
      });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
