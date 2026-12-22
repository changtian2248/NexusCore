/**
 * A8 工具注册表：一个无害的状态工具，加 C8 的六个记忆工具。
 *
 * 接缝 2（第二阶段合并）：记忆工具的名字、描述和 input_schema 全部
 * 消费契约的 MEMORY_TOOL_DEFINITIONS，那是唯一来源——桥上不再手写
 * 一份 schema，C 线改语义（upsert 能更新、search 分页）桥自动跟上，
 * 契约测试还钉着 JSON Schema 和 zod 对齐。handler 走
 * MemoryService.invokeToolForIdentity：capability 只带 session/turn/
 * harness/instance，作用域、成员、使命、隐私模式由服务端每次调用
 * 现查对账。capability 里没有 scope 列表（塞了会过期：成员刚被移出
 * 团队，旧钥匙还开着门），这一点两边注释都写死了，别往回改。
 */
import { ERROR_CODES, MEMORY_TOOL_DEFINITIONS, MEMORY_TOOL_NEEDS, type ErrorCode } from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import type { MemoryService } from "../memory/service.js";
import type { ToolDefinition } from "./types.js";
import { loc } from "@nexuscore/contracts";

export const STATUS_TOOL = "nexus_status.session";
export const MCP_SERVER_NAME = "nexuscore";

/** canonical 名 → MCP 名（点换下划线，Anthropic 工具名不许有点）。 */
export function mcpToolName(canonical: string): string {
  return canonical.replaceAll(".", "_");
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register(definition: ToolDefinition): void {
    if (this.tools.has(definition.name)) {
      throw new Error(`工具 ${definition.name} 已注册`);
    }
    // C6：副作用工具的 schema 统一多一个 call_id，模型看得见才用得上。
    // 在注册口注入，各工具不用各自记得加，也不会漏。
    if (definition.side_effect === true) {
      const schema = structuredClone(definition.input_schema) as Record<string, unknown>;
      const properties = (schema["properties"] ?? {}) as Record<string, unknown>;
      properties["call_id"] = {
        type: "string",
        description:
          "可选但强烈建议：这次调用的唯一号（自己编，如 spawn-jia-1）。响应丢了或拿不准成没成时，拿同一个 call_id 和同样的参数重调，NexusCore 会回第一次的结果、不会执行两遍；换了参数就必须换号",
      };
      schema["properties"] = properties;
      definition = { ...definition, input_schema: schema };
    }
    this.tools.set(definition.name, definition);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  /** MCP 名和 canonical 名都认（CLI 用 canonical，MCP 用下划线版）。 */
  resolve(name: string): ToolDefinition | undefined {
    const direct = this.tools.get(name);
    if (direct !== undefined) return direct;
    for (const tool of this.tools.values()) {
      if (tool.mcp_name === name) return tool;
    }
    return undefined;
  }

  all(): ToolDefinition[] {
    return [...this.tools.values()];
  }
}

const str = (description: string) => ({ type: "string", description });

/**
 * 建内置注册表。memory 用延迟引用：app 里 runtime 先于 MemoryService
 * 构造，桥不能逼着改构造顺序。记忆服务不在时记忆工具如实报错，
 * 不假装写成功了。
 */
export function builtinRegistry(deps: {
  memory: () => MemoryService | null;
  /** B5：团队工具（app 装配时给，延迟引用 teams 服务）。 */
  teamTools?: () => ToolDefinition[];
}): ToolRegistry {
  const registry = new ToolRegistry();

  registry.register({
    name: STATUS_TOOL,
    mcp_name: mcpToolName(STATUS_TOOL),
    description:
      "查看本会话在 NexusCore 里的身份和工具授权：会话/轮次、归属、本轮能调的工具清单。无副作用；工具调不通时先调它确认桥还活着。",
    input_schema: {
      type: "object",
      properties: { echo: str("可选：原样回显的字符串（诊断用）") },
      additionalProperties: false,
    },
    budget: "none",
    side_effect: false,
    affiliations: ["normal", "team_member", "mission", "reviewer", "internal"],
    handler: (ctx, args) => ({
      bridge: "ok",
      session_id: ctx.credential.session_id,
      turn_id: ctx.credential.turn_id,
      harness: ctx.credential.harness,
      affiliation: ctx.credential.affiliation.kind,
      tools: ctx.credential.tools,
      expires: "turn_end",
      ...(typeof args["echo"] === "string" ? { echo: args["echo"] } : {}),
    }),
  });

  for (const definition of MEMORY_TOOL_DEFINITIONS) {
    registry.register({
      name: definition.name,
      mcp_name: mcpToolName(definition.name),
      description: definition.description,
      // 契约里是 as const 的只读形状；桥下发 MCP 时要普通对象，复制一份。
      input_schema: structuredClone(definition.input_schema) as Record<string, unknown>,
      budget: "none",
      // 读工具无副作用；upsert/forget/propose_rule 进幂等账。
      side_effect: MEMORY_TOOL_NEEDS[definition.name] !== "read",
      // 审查员零记忆、内部会话不递归：这两个归属连清单都拿不到记忆工具。
      affiliations: ["normal", "team_member", "mission"],
      handler: (ctx, args) => {
        const memory = deps.memory();
        if (memory === null) {
          throw new HttpError(
            ERROR_CODES.MEMORY_NOT_FOUND,
            loc("长期记忆暂不可用（记忆服务没起来）", "Long-term memory isn't available right now (the memory service isn't up)"),
            loc("如实告诉用户这条没写成，不要建立另一套记忆后备", "Tell the user plainly that this didn't get written; don't build another memory fallback"),
          );
        }
        // 身份只从凭据来；隐私模式和作用域授权在服务端现查、再强制一遍。
        const structured = memory.invokeToolForIdentity(
          {
            session_id: ctx.credential.session_id,
            turn_id: ctx.credential.turn_id,
            harness: ctx.credential.harness,
            instance_id: ctx.credential.instance_id,
          },
          definition.name,
          args,
        );
        if (structured.ok) return structured.result;
        // 桥的审计和 MCP 错误通道认 HttpError；结构化结果的 retryable
        // 和 details 不能在翻译里丢了（版本冲突要告诉模型重读再改）。
        throw new HttpError(structured.error.code as ErrorCode, structured.error.message, structured.error.hint, {
          ...(structured.error.details ?? {}),
          retryable: structured.error.retryable,
          tool: definition.name,
        });
      },
    });
  }
  for (const definition of deps.teamTools?.() ?? []) {
    registry.register(definition);
  }
  return registry;
}
