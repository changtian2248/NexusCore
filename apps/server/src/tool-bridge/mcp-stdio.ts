/**
 * A8 MCP stdio shim：各家 Harness 拉起的就是这个小程序。
 *
 * 它只做一件事——stdin 上逐行读 JSON-RPC，转发给本轮的 loopback 桥，
 * 把响应逐行写回 stdout。桥配置（端点+轮次 capability）的路径从环境
 * 变量来，capability 本身不进 argv（进程列表看不见）；长效凭据它
 * 根本没有。零依赖、只用 node 内置，打包时不用带 node_modules。
 *
 * 桥不可达时回协议错误而不是装死：Harness 能把「MCP server 坏了」
 * 显示出来，比工具静默消失强。
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { request as httpRequest } from "node:http";

interface BridgeConfig {
  endpoint: string;
  capability: string;
}

function loadConfig(): BridgeConfig {
  const path = process.env["NEXUSCORE_TOOL_BRIDGE_CONFIG"];
  if (path === undefined || path === "") {
    throw new Error("缺 NEXUSCORE_TOOL_BRIDGE_CONFIG：这个 shim 只能由 NexusCore 的轮次桥拉起");
  }
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<BridgeConfig>;
  if (typeof parsed.endpoint !== "string" || typeof parsed.capability !== "string") {
    throw new Error("桥配置文件不完整");
  }
  return { endpoint: parsed.endpoint, capability: parsed.capability };
}

const config = loadConfig();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

// 逐条串行转发：MCP 客户端可能并发发请求，但工具调用的先后对记忆
// 写入有意义，串行最不容易出怪事；通知不回响应。
let chain: Promise<void> = Promise.resolve();

lines.on("line", (line) => {
  const text = line.trim();
  if (text === "") return;
  chain = chain.then(async () => {
    let id: unknown = null;
    try {
      const parsed = JSON.parse(text) as { id?: unknown };
      id = parsed.id ?? null;
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      return;
    }
    try {
      // A7：不用 fetch——undici 默认五分钟等不到响应头就掐连接，而权限
      // 询问能合法地挂半小时等用户。node:http 不设超时，等多久都行。
      const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const url = new URL(`${config.endpoint}/mcp`);
        const req = httpRequest(
          {
            hostname: url.hostname,
            port: url.port,
            path: url.pathname,
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${config.capability}`,
              "content-length": Buffer.byteLength(text),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("error", reject);
            res.on("aborted", () => reject(new Error("工具桥响应中断")));
            res.on("end", () =>
              resolve({ status: res.statusCode ?? 500, body: Buffer.concat(chunks).toString("utf8") }),
            );
          },
        );
        req.on("error", reject);
        req.end(text);
      });
      const body = response.body;
      if (response.status === 202 || body === "") return;
      if (response.status < 200 || response.status >= 300) {
        // 401 多半是轮次已结束、capability 被吊销。如实报，别重试。
        if (id !== null) {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: `NexusCore 工具桥拒绝了这次调用（HTTP ${response.status}）：轮次可能已经结束` },
            })}\n`,
          );
        }
        return;
      }
      process.stdout.write(`${body}\n`);
    } catch (error) {
      if (id !== null) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32000,
              message: `NexusCore 工具桥不可达：${error instanceof Error ? error.message : String(error)}`,
            },
          })}\n`,
        );
      }
    }
  });
});

lines.on("close", () => {
  void chain.then(() => process.exit(0));
});
