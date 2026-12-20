/**
 * A8 工具注册表：桥上现在真跑的工具就这些——一个无害的状态工具，
 * 加 C 线已经有的六个记忆工具端点。
 *
 * 记忆工具的协议残缺（upsert 只能新建、search 没 offset）归 C8 修，
 * 这里的 schema 只是如实描述现有契约（packages/contracts/src/nxm/tools.ts），
 * 不在桥上另加限制：C 线改了契约，改这里的 schema 就行，handler 永远
 * 是把参数原样递给 memory.invokeTool，校验和隐私强制都在业务层。
 */
import { ERROR_CODES, NEXUS_MEMORY_TOOLS } from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import type { MemoryService } from "../memory/service.js";
import type { ToolDefinition } from "./types.js";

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
const SCOPE_ID = str("记忆作用域 id，只能用注入模板里列出的授权作用域");

/**
 * 六个记忆工具的 MCP 描述。描述是给模型看的，写清「先查再写、写成功
 * 才说保存了」；但描述不是边界——服务端的作用域授权和隐私模式才是。
 */
const MEMORY_TOOL_SPECS: Record<
  (typeof NEXUS_MEMORY_TOOLS)[number],
  { description: string; input_schema: Record<string, unknown> }
> = {
  "nexus_memory.index": {
    description:
      "读取一个记忆作用域的索引（条目标题与摘要的清单）。会话开始时注入的索引可能已经旧了，需要最新清单时调它；不要一次性把整个记忆库拉进来。",
    input_schema: {
      type: "object",
      properties: {
        scope_id: SCOPE_ID,
        max_tokens: { type: "integer", minimum: 100, maximum: 8000, description: "索引预算（token 粗估）" },
      },
      required: ["scope_id"],
      additionalProperties: false,
    },
  },
  "nexus_memory.search": {
    description: "在一个记忆作用域里按关键词检索条目。写入新条目前先查，避免同一件事攒出好几条重复记忆。",
    input_schema: {
      type: "object",
      properties: {
        scope_id: SCOPE_ID,
        query: str("检索词，最长 300 字；空串表示列最近的条目"),
        type: { type: "string", enum: ["user", "feedback", "project", "reference"] },
        tag: str("按标签过滤"),
        status: { type: "string", enum: ["active", "archived", "superseded"] },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      },
      required: ["scope_id"],
      additionalProperties: false,
    },
  },
  "nexus_memory.read": {
    description: "按条目 id 读取一条记忆的全文和修订历史。",
    input_schema: {
      type: "object",
      properties: { scope_id: SCOPE_ID, entry_id: str("条目 id（来自索引或检索结果）") },
      required: ["scope_id", "entry_id"],
      additionalProperties: false,
    },
  },
  "nexus_memory.upsert": {
    description:
      "写入一条长期记忆。用户要求记住、或出现重要反馈/稳定偏好/已确认决策时用。只记有证据、对以后有价值的信息，写清原因和适用条件；绝不记密钥令牌。工具返回成功之后才能对用户说「已保存」，失败就如实说没写成。",
    input_schema: {
      type: "object",
      properties: {
        scope_id: SCOPE_ID,
        type: {
          type: "string",
          enum: ["user", "feedback", "project", "reference"],
          description: "user=用户偏好背景 feedback=工作方式反馈 project=项目事实决策 reference=外部资源指针",
        },
        title: str("一句话标题，最长 200 字"),
        summary: str("摘要，最长 600 字"),
        body_md: str("正文（Markdown）：把背景、原因、适用条件写全，读者没有本会话上下文"),
        tags: { type: "array", items: { type: "string" } },
        source_refs: { type: "array", items: { type: "string" }, description: "来源引用（可选）" },
        idempotency_key: str("幂等键：同一请求重试时带同一个键，避免重复写入"),
        change_reason: str("为什么记这条（可选）"),
      },
      required: ["scope_id", "type", "title", "body_md"],
      additionalProperties: true,
    },
  },
  "nexus_memory.forget": {
    description: "遗忘一条记忆（归档或删除）。用户明确要求遗忘时才用，不要自己决定删用户的记忆。",
    input_schema: {
      type: "object",
      properties: {
        scope_id: SCOPE_ID,
        entry_id: str("条目 id"),
        reason: str("遗忘原因"),
        mode: { type: "string", enum: ["archive", "delete"], default: "archive" },
      },
      required: ["scope_id", "entry_id", "reason"],
      additionalProperties: false,
    },
  },
  "nexus_memory.propose_rule": {
    description:
      "提议把一条经验变成规则。只是提案，要用户审批才生效；记忆本身不是强制规则，别绕过审批自己立规矩。",
    input_schema: {
      type: "object",
      properties: {
        scope_id: SCOPE_ID,
        title: str("提案标题"),
        rationale: str("为什么需要这条规则"),
        proposed_rule: str("规则全文"),
        source_entry_ids: { type: "array", items: { type: "string" } },
      },
      required: ["scope_id", "title", "rationale", "proposed_rule"],
      additionalProperties: false,
    },
  },
};

/**
 * 建内置注册表。memory 用延迟引用：app 里 runtime 先于 MemoryService
 * 构造，桥不能逼着改构造顺序。记忆服务不在时记忆工具如实报错，
 * 不假装写成功了。
 */
export function builtinRegistry(deps: { memory: () => MemoryService | null }): ToolRegistry {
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

  for (const name of NEXUS_MEMORY_TOOLS) {
    const spec = MEMORY_TOOL_SPECS[name];
    registry.register({
      name,
      mcp_name: mcpToolName(name),
      description: spec.description,
      input_schema: spec.input_schema,
      budget: "none",
      // 审查员零记忆、内部会话不递归：这两个归属连清单都拿不到记忆工具。
      affiliations: ["normal", "team_member", "mission"],
      handler: (ctx, args) => {
        const memory = deps.memory();
        if (memory === null) {
          throw new HttpError(
            ERROR_CODES.MEMORY_NOT_FOUND,
            "长期记忆暂不可用（记忆服务没起来）",
            "如实告诉用户这条没写成，不要建立另一套记忆后备",
          );
        }
        // 身份只从凭据来；隐私模式和作用域授权在 invokeTool 里再强制一遍。
        return memory.invokeTool({ kind: "session", id: ctx.credential.session_id }, name, args);
      },
    });
  }
  return registry;
}
