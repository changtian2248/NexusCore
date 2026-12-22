/**
 * A8 MCP 协议处理（JSON-RPC 2.0，tools 面）。
 *
 * 自己写而不是引 SDK：桥要的只是 initialize / ping / tools/list /
 * tools/call 这一小面，零依赖能让 stdio shim 和轮次 HTTP 桥共用同一份
 * 判定，也免得 SDK 的传输假设反过来绑架轮次凭据设计。协议版本按 MCP
 * 规矩协商：客户端要的版本我们认就回同一个，不认就回我们最新的，
 * 客户端不接受会自己断开——不假装支持没测过的版本。
 */
import { MCP_SERVER_NAME } from "./registry.js";
import type { ToolDefinition } from "./types.js";

/** 我们真实现并测过的协议版本。加新版本前先拿真实客户端握手过。 */
export const MCP_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18"] as const;
export const MCP_LATEST_PROTOCOL = "2025-06-18";

export interface McpBackend {
  listTools(): ToolDefinition[];
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: Record<string, unknown>;
}

function result(id: string | number | null, value: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result: value };
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

/**
 * 处理一条 JSON-RPC 消息。通知（没 id）返回 null。
 * 工具层面的失败（被拒、参数不合法、记忆不可用）按 MCP 规矩回
 * isError 结果而不是协议错误——模型得看见失败原因并如实转告用户，
 * 协议错误只留给「这条消息本身没法处理」。
 */
export async function handleMcpMessage(
  backend: McpBackend,
  raw: unknown,
): Promise<Record<string, unknown> | null> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return rpcError(null, -32600, "Invalid Request: 期望一条 JSON-RPC 对象");
  }
  const request = raw as JsonRpcRequest;
  const id = request.id ?? null;
  const method = typeof request.method === "string" ? request.method : "";
  const isNotification = request.id === undefined || request.id === null;

  if (method.startsWith("notifications/")) return null;

  switch (method) {
    case "initialize": {
      const asked = request.params?.["protocolVersion"];
      const protocolVersion =
        typeof asked === "string" && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked)
          ? asked
          : MCP_LATEST_PROTOCOL;
      return result(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, title: "NexusCore 工具桥", version: "0.1.0" },
        instructions:
          "NexusCore 的本机会话工具。清单已经按本会话的授权裁剪过，清单里没有的工具就是本会话不许调的，不要尝试绕过。写入类工具返回成功之前，不要对用户声称已经保存。",
      });
    }
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, {
        tools: backend.listTools().map((tool) => ({
          name: tool.mcp_name,
          title: tool.name,
          description: tool.description,
          inputSchema: tool.input_schema,
          ...(tool.side_effect === false
            ? { annotations: { readOnlyHint: true, destructiveHint: false } }
            : tool.side_effect === true
              ? { annotations: { readOnlyHint: false } }
              : {}),
        })),
      });
    case "tools/call": {
      const name = request.params?.["name"];
      if (typeof name !== "string" || name === "") {
        return rpcError(id, -32602, "Invalid params: tools/call 需要工具名");
      }
      const argsRaw = request.params?.["arguments"];
      const args =
        argsRaw !== null && typeof argsRaw === "object" && !Array.isArray(argsRaw)
          ? (argsRaw as Record<string, unknown>)
          : {};
      try {
        const value = await backend.callTool(name, args);
        const text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "null");
        return result(id, {
          content: [{ type: "text", text }],
          ...(value !== null && typeof value === "object" && !Array.isArray(value)
            ? { structuredContent: value }
            : {}),
          isError: false,
        });
      } catch (error) {
        const err = error as { code?: string; message?: string; hint?: string | null };
        const text = [
          err.code !== undefined ? `[${err.code}] ${err.message ?? "工具调用失败"}` : (err.message ?? "工具调用失败"),
          ...(err.hint ? [err.hint] : []),
        ].join("\n");
        return result(id, { content: [{ type: "text", text }], isError: true });
      }
    }
    default:
      if (isNotification) return null;
      return rpcError(id, -32601, `Method not found: ${method || "(空)"}`, {
        supported: ["initialize", "ping", "tools/list", "tools/call"],
      });
  }
}
