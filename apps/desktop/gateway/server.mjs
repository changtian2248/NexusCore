#!/usr/bin/env node
// NexusCore 本地同源网关（零依赖 ESM，Node >= 24，仅使用 node:* 内置模块）。
//
// 职责：
//  1. 对 WebView 提供同源静态界面（renderer dist）与 /api/*、/ws 反向代理；
//  2. C1 鉴权：网关不再替来访者补令牌。每个 HTTP 请求和 WS 连接都得先过三道——
//     Host 必须是 127.0.0.1:<自己的端口>（挡 DNS 重绑定）、Origin 有就必须是自己、
//     还得带着桌面凭据 cookie。凭据由桌面壳用一次性引导令牌换，换完令牌作废；
//     过了闸才现读 <dataDir>/runtime/server.json 向上游注入 runtime token，
//     WebView 本身永远拿不到那个 token。远程模式已删：单个静态 token 全权的做法不再支持；
//  3. 可选拉起并看护本地 runtime 子进程，退出时只终止自己启动的子进程。

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HOST = "127.0.0.1";
const LOCAL_UNAVAILABLE_CODE = "NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE";
const UNAVAILABLE_MESSAGE = "未连接到本地服务";
const UNAVAILABLE_HINT =
  "请确认 NexusCore 本地运行时已启动（runtime/server.json 存在）；界面会自动重试。";

/** 静态资源 MIME 表（与 UI 包口径一致，覆盖常见图片/字体/音视频；未知扩展名回退 application/octet-stream）。 */
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".opus": "audio/ogg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

function buildStrongEtag(stat) {
  const digest = createHash("sha256")
    .update(`${stat.size}:${Math.trunc(stat.mtimeMs)}:${stat.ino}`, "utf8")
    .digest("hex")
    .slice(0, 16);
  return `"${digest}"`;
}

function isIfRangeSatisfied(ifRangeHeader, etag, lastModified) {
  if (ifRangeHeader === undefined) return true;
  const value = String(ifRangeHeader).trim();
  if (value.length === 0) return true;
  if (value.startsWith("W/") || value.startsWith("w/")) return false;
  if (value.startsWith('"')) return value === etag;
  const candidateMs = Date.parse(value);
  const lastModMs = Date.parse(lastModified);
  if (!Number.isFinite(candidateMs) || !Number.isFinite(lastModMs)) return false;
  return candidateMs === Math.floor(lastModMs / 1000) * 1000;
}

function parseSingleByteRange(rangeHeader, size) {
  if (rangeHeader === undefined) return { kind: "none" };
  const raw = String(rangeHeader).trim();
  if (raw.length === 0) return { kind: "none" };
  const match = /^bytes=(.+)$/i.exec(raw);
  if (match === null) return { kind: "ignore" };
  const spec = match[1].trim();
  if (spec.length === 0 || spec.includes(",")) return { kind: "ignore" };
  const parts = /^(\d*)-(\d*)$/.exec(spec);
  if (parts === null) return { kind: "ignore" };
  const [, startStr, endStr] = parts;
  if (startStr.length === 0 && endStr.length === 0) return { kind: "ignore" };
  if (startStr.length === 0) {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || size <= 0) return { kind: "unsatisfiable" };
    return { kind: "range", start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0) return { kind: "ignore" };
  if (endStr.length === 0) {
    if (size <= 0 || start >= size) return { kind: "unsatisfiable" };
    return { kind: "range", start, end: size - 1 };
  }
  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < 0) return { kind: "ignore" };
  if (size <= 0 || start >= size || start > rawEnd) return { kind: "unsatisfiable" };
  return { kind: "range", start, end: Math.min(rawEnd, size - 1) };
}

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

/** 上游不可用时的 502 错误信封。 */
function sendUnavailable(res) {
  if (res.headersSent || res.writableEnded) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({
    error: {
      code: LOCAL_UNAVAILABLE_CODE,
      message: UNAVAILABLE_MESSAGE,
      hint: UNAVAILABLE_HINT,
      details: {},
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
 * C1：远程模式已经删了，但旧配置不能被静默忽略——用户以为连的是远程，
 * 实际却在改本地数据，那比报错糟糕得多。见到任何远程信号就明确拒绝启动。
 */
function assertRemoteDisabled({ options, env, dataDir }) {
  const signals = [];
  if (options.remoteUrl || options.remoteToken) signals.push("options.remoteUrl/remoteToken");
  if ((env.NEXUSCORE_REMOTE_URL ?? "").trim() !== "") signals.push("NEXUSCORE_REMOTE_URL");
  if ((env.NEXUSCORE_REMOTE_TOKEN ?? "").trim() !== "") signals.push("NEXUSCORE_REMOTE_TOKEN");
  if (fs.existsSync(path.join(dataDir, "remote.json"))) signals.push("<dataDir>/remote.json");
  if (signals.length === 0) return;
  throw new Error(
    `远程模式已禁用（检测到 ${signals.join("、")}）：单个静态令牌暴露全部 API 的做法不再支持。` +
      "请删掉远程配置后本地运行；远程访问等设备配对、每设备凭据和权限分级做好再开。",
  );
}

const DESKTOP_COOKIE = "nexus_desktop";

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ""), "utf8");
  const right = Buffer.from(String(b ?? ""), "utf8");
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

function cookieValue(header, name) {
  if (typeof header !== "string") return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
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

  assertRemoteDisabled({ options, env: baseEnv, dataDir });
  const spawnRuntime =
    options.spawnRuntime !== undefined ? Boolean(options.spawnRuntime) : runtimeDirRaw !== undefined;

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
    mode: "local",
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

  // C1 桌面凭据：进程内随机生成，重启就换。bootstrapToken 只用一次——
  // 桌面壳从 0600 的 gateway.json 读它，让 WebView 来换 HttpOnly cookie，换完作废并擦文件。
  const desktopCredential = randomBytes(32).toString("hex");
  let bootstrapToken = randomBytes(32).toString("hex");

  /**
   * 三道闸，顺序有讲究：
   * 1. Host 必须是 127.0.0.1:<自己的端口>——DNS 重绑定的网页 Host 是它自己的域名，这里就死了；
   * 2. Origin 有就必须是自己，跨站请求直接拒；
   * 3. 桌面凭据 cookie 对不上就是 401，随机端口不算鉴权。
   * 返回 null = 放行，否则是 { status, message }。
   */
  function checkDesktopRequest(req, { requireCredential = true } = {}) {
    if (actualPort === null) return { status: 503, message: "Gateway Not Ready" };
    const allowedHosts =
      actualPort === 80 ? new Set([`${HOST}:80`, HOST]) : new Set([`${HOST}:${actualPort}`]);
    const allowedOrigins =
      actualPort === 80
        ? new Set([`http://${HOST}:80`, `http://${HOST}`])
        : new Set([`http://${HOST}:${actualPort}`]);
    if (!allowedHosts.has(req.headers.host)) {
      return { status: 403, message: "Forbidden Host" };
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin)) {
      return { status: 403, message: "Forbidden Origin" };
    }
    if (req.headers["sec-fetch-site"] === "cross-site") {
      return { status: 403, message: "Forbidden Origin" };
    }
    if (!requireCredential) return null;
    if (!safeEqual(cookieValue(req.headers.cookie, DESKTOP_COOKIE), desktopCredential)) {
      return { status: 401, message: "Unauthorized" };
    }
    return null;
  }

  function sendAuthFailure(res, failure, pathname) {
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      const body = JSON.stringify({
        error: {
          code: failure.status === 401 ? "NXC-AUTH-UNAUTHORIZED" : "NXC-AUTH-FORBIDDEN",
          message: failure.status === 401 ? "没有桌面凭据" : "请求来源不被允许",
          hint: "请从 NexusCore 桌面应用打开；直接访问网关端口不再放行。",
          details: {},
        },
      });
      res.writeHead(failure.status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-store",
        ...SECURITY_HEADERS,
      });
      res.end(body);
      return;
    }
    sendText(res, failure.status, failure.message);
  }

  /** 当前活动的 WS 隧道（网关 close 时统一断开）。 */
  const tunnels = new Set();

  /** 每次调用现读 runtime/server.json；缺失 / 损坏 / 字段非法返回 null（本地模式保留不动）。 */
  function readRuntime() {
    try {
      const raw = fs.readFileSync(cfg.serverFile, "utf8");
      const parsed = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null) return null;
      const port = parsed.port;
      // C5：令牌单独放在同目录 owner-token（0600），server.json 只有指针。
      // 旧字段还认，升级期旧服务端可能还活着。
      let token = typeof parsed.token === "string" ? parsed.token : "";
      if (token === "" && typeof parsed.token_file === "string" && /^[A-Za-z0-9._-]+$/.test(parsed.token_file)) {
        token = fs.readFileSync(path.join(path.dirname(cfg.serverFile), parsed.token_file), "utf8").trim();
      }
      if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535) {
        return null;
      }
      if (typeof token !== "string" || token.length === 0) return null;
      return { port, token };
    } catch {
      return null;
    }
  }

  /** 解析本地上游（现读 server.json）；不可用时返回 null。 */
  function resolveUpstream() {
    const runtime = readRuntime();
    if (runtime === null) return null;
    return {
      kind: "local",
      host: HOST,
      port: runtime.port,
      hostHeader: `${HOST}:${runtime.port}`,
      pathPrefix: "",
      token: runtime.token,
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
    if (!cfg.spawnRuntime) return;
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
    let killTimer = null;
    const exited = new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer !== null) clearTimeout(killTimer);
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
        // 下面兜底。
      }
    } else if (target.pid !== undefined) {
      // 非 Windows：先发 SIGTERM，若 2.5s 后仍未退出再升级为 SIGKILL。
      try {
        target.kill("SIGTERM");
      } catch {
        // 忽略。
      }
      killTimer = setTimeout(() => {
        if (target.exitCode === null && target.signalCode === null) {
          try {
            target.kill("SIGKILL");
          } catch {
            // 忽略。
          }
        }
      }, 2500);
      killTimer.unref?.();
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
    const etag = buildStrongEtag(stat);
    const lastModified = new Date(stat.mtimeMs).toUTCString();
    const baseHeaders = {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      ETag: etag,
      "Last-Modified": lastModified,
      "Cache-Control": cacheControl,
      ...SECURITY_HEADERS,
    };
    if (req.method === "HEAD") {
      res.writeHead(200, { ...baseHeaders, "Content-Length": stat.size });
      res.end();
      return;
    }
    const rawRange = req.headers["range"];
    const rawIfRange = req.headers["if-range"];
    const shouldApplyRange =
      rawRange !== undefined && isIfRangeSatisfied(rawIfRange, etag, lastModified);
    const parsedRange = shouldApplyRange
      ? parseSingleByteRange(rawRange, stat.size)
      : { kind: "none" };
    if (parsedRange.kind === "unsatisfiable") {
      res.writeHead(416, {
        ...baseHeaders,
        "Content-Range": `bytes */${stat.size}`,
        "Content-Length": 0,
      });
      res.end();
      return;
    }
    const status = parsedRange.kind === "range" ? 206 : 200;
    const responseHeaders =
      parsedRange.kind === "range"
        ? {
            ...baseHeaders,
            "Content-Range": `bytes ${parsedRange.start}-${parsedRange.end}/${stat.size}`,
            "Content-Length": parsedRange.end - parsedRange.start + 1,
          }
        : {
            ...baseHeaders,
            "Content-Length": stat.size,
          };
    const streamOptions =
      parsedRange.kind === "range"
        ? { start: parsedRange.start, end: parsedRange.end }
        : undefined;
    res.writeHead(status, responseHeaders);
    const stream = fs.createReadStream(real, streamOptions);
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
    // 现读 server.json，跟随 runtime 重启/换端口/换 token。
    const upstream = resolveUpstream();
    if (upstream === null) {
      sendUnavailable(res);
      return;
    }
    const headers = { ...req.headers };
    // 删除客户端凭据与逐跳头，由网关重建。桌面 cookie 也不往上游传，它只对网关有意义。
    delete headers["authorization"];
    delete headers["cookie"];
    delete headers["host"];
    delete headers["connection"];
    delete headers["keep-alive"];
    delete headers["proxy-connection"];
    delete headers["transfer-encoding"];
    delete headers["upgrade"];
    headers["authorization"] = `Bearer ${upstream.token}`;
    // Host 重建为上游自己的 127.0.0.1:<port>。
    headers["host"] = upstream.hostHeader;

    let proxyReq;
    try {
      proxyReq = http.request({
        host: HOST,
        port: upstream.port,
        method: req.method,
        path: forwardPath,
        headers,
        // 每次新建短连接：runtime 换端口不会复用旧 socket，退出时也不留 keep-alive 句柄。
        agent: false,
      });
    } catch {
      sendUnavailable(res);
      return;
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
      if (!res.headersSent) sendUnavailable(res);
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
    const failure = checkDesktopRequest(req);
    if (failure !== null) {
      socket.write(
        `HTTP/1.1 ${failure.status} ${failure.message}\r\nConnection: close\r\n\r\n`,
      );
      socket.destroy();
      return;
    }
    const upstreamTarget = resolveUpstream();
    if (upstreamTarget === null) {
      socket.destroy();
      return;
    }

    // 目标 path 由 rewriteWsPath 保留 after_seq 并只补一份 runtime token。
    const targetPath = `${upstreamTarget.pathPrefix}${rewriteWsPath(
      parsed.pathname,
      parsed.search,
      upstreamTarget.token,
    )}`;
    // 重写请求行与 Host，保留其余升级头（Connection/Upgrade/Sec-WebSocket-* 等）。
    // Host 重建为上游自己的 127.0.0.1:<port>。
    const lines = [`GET ${targetPath} HTTP/1.1`, `Host: ${upstreamTarget.hostHeader}`];
    const rawHeaders = req.rawHeaders;
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      const name = rawHeaders[i];
      const lower = name.toLowerCase();
      if (lower === "host" || lower === "proxy-connection" || lower === "cookie") continue;
      lines.push(`${name}: ${rawHeaders[i + 1]}`);
    }
    const requestHead = `${lines.join("\r\n")}\r\n\r\n`;

    const upstream = net.connect({ host: HOST, port: upstreamTarget.port });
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
    upstream.once("connect", startTunnel);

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

      // 一次性引导：桌面壳把 WebView 送到这里换 cookie。令牌对一次就作废，
      // 之后谁拿着旧链接来都只会吃 401。
      if (pathname === "/__desktop/bootstrap") {
        const hostFailure = checkDesktopRequest(req, { requireCredential: false });
        if (hostFailure !== null) {
          sendAuthFailure(res, hostFailure, pathname);
          return;
        }
        if (bootstrapToken === null || !safeEqual(parsed.searchParams.get("token"), bootstrapToken)) {
          sendAuthFailure(res, { status: 401, message: "Unauthorized" }, pathname);
          return;
        }
        const previousBootstrap = bootstrapToken;
        bootstrapToken = null;
        try {
          writeGatewayFile();
        } catch (err) {
          bootstrapToken = previousBootstrap;
          throw err;
        }
        res.writeHead(302, {
          Location: "/host.html",
          "Set-Cookie": `${DESKTOP_COOKIE}=${desktopCredential}; HttpOnly; SameSite=Strict; Path=/`,
          "Cache-Control": "no-store",
          ...SECURITY_HEADERS,
        });
        res.end();
        return;
      }

      const failure = checkDesktopRequest(req);
      if (failure !== null) {
        sendAuthFailure(res, failure, pathname);
        return;
      }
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
      mode: cfg.mode,
    };
    // 一次性引导令牌：桌面壳读它换 cookie，换完这里立刻擦掉。文件是 0600。
    if (bootstrapToken !== null) info.bootstrap_token = bootstrapToken;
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
    if (closePromise) {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      await stopRuntime();
      throw new Error("gateway 已在监听期间关闭");
    }
    listening = true;
    const address = server.address();
    actualPort =
      address !== null && typeof address === "object" ? address.port : cfg.gatewayPort;
    url = `http://${HOST}:${actualPort}`;
    try {
      writeGatewayFile();
    } catch (err) {
      listening = false;
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      await stopRuntime();
      throw err;
    }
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
    /** 一次性引导令牌（用过就是 null）。同进程调用方用；桌面壳读 gateway.json。 */
    get bootstrapToken() {
      return bootstrapToken;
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
    bootstrapToken: gateway.bootstrapToken,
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
