/**
 * A7：Claude Code --permission-prompt-tool 的询问形状 ↔ 统一审批条目。
 *
 * Claude 的权限系统调用桥上工具时给 { tool_name, input, tool_use_id }，
 * 等的答复是 JSON：{ behavior: "allow", updatedInput } 或
 * { behavior: "deny", message }。这里只做翻译，判定全在审批服务；
 * 翻不出来的工具按 tool 类进收件箱，不因为不认识就放行。
 */
import type { ApprovalOutcome, NativeApprovalRequest } from "@nexuscore/contracts";

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const NETWORK_TOOLS = new Set(["WebFetch", "WebSearch"]);

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

export function nativeRequestFromPrompt(args: Record<string, unknown>): NativeApprovalRequest {
  const toolName = str(args["tool_name"]) ?? "unknown";
  const input =
    args["input"] !== null && typeof args["input"] === "object" && !Array.isArray(args["input"])
      ? (args["input"] as Record<string, unknown>)
      : {};
  if (toolName === "Bash") {
    const command = str(input["command"]);
    return {
      channel: "permission_prompt_tool",
      action_kind: "command",
      tool_name: toolName,
      summary: `运行命令：${command ?? "（命令为空）"}`,
      params: input,
      target: command,
      supports_modify: true,
    };
  }
  if (WRITE_TOOLS.has(toolName)) {
    const path = str(input["file_path"]) ?? str(input["notebook_path"]) ?? str(input["path"]);
    return {
      channel: "permission_prompt_tool",
      action_kind: "file_write",
      tool_name: toolName,
      summary: `写文件：${path ?? "（路径不明）"}`,
      params: input,
      target: path,
      supports_modify: true,
    };
  }
  if (NETWORK_TOOLS.has(toolName)) {
    const target = str(input["url"]) ?? str(input["query"]);
    return {
      channel: "permission_prompt_tool",
      action_kind: "network",
      tool_name: toolName,
      summary: `访问网络：${target ?? toolName}`,
      params: input,
      target: str(input["url"]),
      supports_modify: true,
    };
  }
  return {
    channel: "permission_prompt_tool",
    action_kind: "tool",
    tool_name: toolName,
    summary: `使用工具 ${toolName}`,
    params: input,
    target: str(input["file_path"]) ?? str(input["path"]) ?? str(input["url"]),
    supports_modify: true,
  };
}

/**
 * 审批结果 → Claude 等的答复。批准必须带 updatedInput（原样或修改后）。
 * 返回 JSON 字符串而不是对象：A7 真测实测（Claude 2.1.353），MCP
 * 结果带 structuredContent 时它直接报 "Permission prompt tool
 * returned an invalid result. Expected a single text block"，
 * 批准了也不执行。字符串经 MCP 层就是单个文本块。
 */
export function promptReplyOf(
  outcome: ApprovalOutcome,
  originalInput: Record<string, unknown>,
): string {
  if (outcome.decision === "deny") {
    return JSON.stringify({ behavior: "deny", message: outcome.reason });
  }
  if (outcome.decision === "allow_modified") {
    return JSON.stringify({ behavior: "allow", updatedInput: outcome.modified_input });
  }
  return JSON.stringify({ behavior: "allow", updatedInput: originalInput });
}
