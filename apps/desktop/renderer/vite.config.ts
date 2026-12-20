import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";

/**
 * NexusCore 渲染进程 Dev 代理。
 *
 * 浏览器侧永远拿不到 token：只访问同源 /api 与 /ws，由 Vite 代理在每次请求时
 * 现读 `<dataDir>/runtime/server.json`：
 *  - 端口：动态写入转发目标的 target（后端换端口也能跟上）
 *  - HTTP：proxyReq 事件里注入 `Authorization: Bearer <token>`
 *  - WebSocket：rewrite 在升级 URL 上补 `token=<token>`（保留原有 after_seq），
 *    proxyReqWs 兜底
 *  - 后端未启动 / server.json 缺失：返回 502 + 错误信封（WS 直接断开让客户端退避重连）
 */

interface RuntimeInfo {
  readonly port: number;
  readonly token: string;
}

const DEFAULT_PORT = 43110;
const LOCAL_UNAVAILABLE_CODE = "NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE";

type ProxyInstance = Parameters<NonNullable<ProxyOptions["configure"]>>[0];

function resolveRuntimeFile(): string {
  const fromEnv = process.env["NEXUSCORE_DATA_DIR"];
  const dataDir =
    fromEnv !== undefined && fromEnv.trim() !== ""
      ? fromEnv
      : path.join(os.homedir(), ".nexuscore");
  return path.join(dataDir, "runtime", "server.json");
}

/** 每次调用现读 server.json；文件不存在 / 内容不合法时返回 null。 */
function readRuntime(): RuntimeInfo | null {
  try {
    const raw = fs.readFileSync(resolveRuntimeFile(), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const port = record["port"];
    const token = record["token"];
    if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return null;
    }
    if (typeof token !== "string" || token.length === 0) return null;
    return { port, token };
  } catch {
    return null;
  }
}

function dynamicTarget(): string | null {
  const runtime = readRuntime();
  return runtime ? `http://127.0.0.1:${runtime.port}` : null;
}

function isServerResponse(value: unknown): value is ServerResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ServerResponse).writeHead === "function" &&
    typeof (value as ServerResponse).end === "function" &&
    "req" in value
  );
}

function sendUnavailable(res: ServerResponse): void {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify({
    error: {
      code: LOCAL_UNAVAILABLE_CODE,
      message: "未连接到本地服务",
      hint: "请确认 NexusCore 后端已启动（runtime/server.json 存在且端口可达）；界面会自动重试。",
      details: {},
    },
  });
  res.writeHead(502, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

/** 在升级 URL 上补 token，保留原有查询参数（如 after_seq）。 */
function withToken(rawPath: string, token: string): string {
  try {
    const url = new URL(rawPath, "http://127.0.0.1");
    url.searchParams.set("token", token);
    return `${url.pathname}${url.search}`;
  } catch {
    const sep = rawPath.includes("?") ? "&" : "?";
    return `${rawPath}${sep}token=${encodeURIComponent(token)}`;
  }
}

/**
 * http-proxy-3 支持按次传入 options（`proxy.web(req, res, { target })`），
 * 这里包装 web / ws，在每次转发前现读 server.json 的端口作为 target。
 */
function injectDynamicTarget(proxy: ProxyInstance): void {
  type AnyFn = (...args: unknown[]) => void;
  const mutable = proxy as unknown as { web: AnyFn; ws: AnyFn };
  const originalWeb = mutable.web.bind(proxy);
  const originalWs = mutable.ws.bind(proxy);

  mutable.web = (req, res, options, ...rest) => {
    const target = dynamicTarget();
    if (target !== null) {
      const base =
        typeof options === "object" && options !== null
          ? (options as Record<string, unknown>)
          : {};
      originalWeb(req, res, { ...base, target }, ...rest);
    } else {
      originalWeb(req, res, options, ...rest);
    }
  };

  mutable.ws = (req, socket, head, ...rest) => {
    const target = dynamicTarget();
    originalWs(req, socket, head, target !== null ? { target } : {}, ...rest);
  };
}

function createUnavailableBypass(): NonNullable<ProxyOptions["bypass"]> {
  return (_req: IncomingMessage, res: ServerResponse | undefined) => {
    if (readRuntime() !== null) return undefined;
    if (res !== undefined && isServerResponse(res)) {
      sendUnavailable(res);
    }
    // 返回 false：HTTP 请求由上面的 502 响应结束；WS 升级由 Vite 关闭 socket。
    return false;
  };
}

function attachProxyErrorHandler(proxy: ProxyInstance): void {
  proxy.on("error", (_err, _req, res) => {
    if (isServerResponse(res)) {
      sendUnavailable(res);
    }
  });
}

const apiProxy: ProxyOptions = {
  target: `http://127.0.0.1:${DEFAULT_PORT}`,
  changeOrigin: false,
  bypass: createUnavailableBypass(),
  configure(proxy) {
    injectDynamicTarget(proxy);
    attachProxyErrorHandler(proxy);
    // 每次请求现读 server.json，注入最新的 Bearer token。
    proxy.on("proxyReq", (proxyReq) => {
      const runtime = readRuntime();
      if (runtime !== null) {
        proxyReq.setHeader("Authorization", `Bearer ${runtime.token}`);
      }
    });
  },
};

const wsProxy: ProxyOptions = {
  target: `ws://127.0.0.1:${DEFAULT_PORT}`,
  ws: true,
  changeOrigin: false,
  bypass: createUnavailableBypass(),
  rewrite(pathname) {
    const runtime = readRuntime();
    if (runtime === null) return pathname;
    return withToken(pathname, runtime.token);
  },
  configure(proxy) {
    injectDynamicTarget(proxy);
    attachProxyErrorHandler(proxy);
    // 兜底：若 rewrite 未生效，确保升级请求路径也带上最新 token。
    proxy.on("proxyReqWs", (proxyReq, _req) => {
      const runtime = readRuntime();
      if (runtime === null) return;
      const current = proxyReq.path ?? "";
      if (/[?&]token=/.test(current)) return;
      proxyReq.path = withToken(current, runtime.token);
    });
  },
};

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": apiProxy,
      "/ws": wsProxy,
    },
  },
  build: {
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      input: {
        index: fileURLToPath(new URL("./index.html", import.meta.url)),
        host: fileURLToPath(new URL("./host.html", import.meta.url)),
      },
    },
  },
});
