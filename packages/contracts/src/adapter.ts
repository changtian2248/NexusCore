import type { HarnessDescriptor } from "./harness.js";
import type { EventDataMap, EventType } from "./events.js";
import type { MemoryInjection } from "./nxm/tools.js";

/** 由 server 统一收口的事件类型，适配器不得产出。 */
export const SERVER_OWNED_EVENT_TYPES = [
  "session.updated",
  "user.message",
  "turn.started",
  "turn.completed",
] as const;

export type ServerOwnedEventType = (typeof SERVER_OWNED_EVENT_TYPES)[number];

export type AdapterEventType = Exclude<EventType, ServerOwnedEventType>;

export interface AdapterEvent<T extends AdapterEventType = AdapterEventType> {
  type: T;
  data: EventDataMap[T];
}

/**
 * A8 工具通道句柄（v1 运行时的落地版，形状对齐契约 v2 草案 §5 的
 * `ToolChannelHandle`）。适配器拿到的只是受限临时文件的路径：
 * 轮次级 capability 躺在 0600 的桥配置文件里，不进 argv、不进 prompt、
 * 不进日志和事件。轮次一结束服务端吊销 capability 并删掉整个目录，
 * 所以适配器不许把这些路径存下来跨轮次用。
 */
export interface ToolChannelHandle {
  transport: "mcp_stdio" | "controlled_cli";
  /** MCP server 在各家配置里的名字（工具名会带上它的前缀，如 mcp__nexuscore__…）。 */
  server_name: string;
  /** 现成的 MCP 配置文件（0600）：支持 `--mcp-config <文件>` 的家直接传路径。 */
  mcp_config_file: string;
  /** 桥配置文件（0600，含轮次 capability）。shim/CLI 靠环境变量找到它。 */
  bridge_config_file: string;
  /** stdio shim 入口。自己拼 MCP 配置的家用 `node <shim_path>`。 */
  shim_path: string;
  /** 受控 CLI 入口（无 MCP 的家走它，同一服务、同一身份）。 */
  cli_path: string;
  /** 跑 shim/CLI 用的 node（服务端自己的运行时，不假设用户 PATH 里有）。 */
  node_path: string;
  /** 本轮真能调的工具（canonical 名，如 nexus_memory.search），和注入模板对齐。 */
  tools: string[];
  expires: "turn_end";
}

/** 本轮记忆注入怎么投递（A8 缓存友好）：full 首投、delta 只投变了的部分、none 已在上下文里。 */
export type InjectionDelivery = "full" | "delta" | "none";

export interface AdapterRunInput {
  session_id: string;
  turn_id: string;
  ordinal: number;
  text: string;
  harness_session_id: string | null;
  model: string | null;
  effort: string | null;
  permission_mode: string | null;
  workspace_path: string | null;
  harness_slot: string | null;
  harness_profile: string | null;
  signal: AbortSignal;
  /**
   * CT3-BE-06：NexusMemory 会话注入清单。旧调用方不传即等价未启用（null），
   * 适配器据此关闭原生记忆并在必要时注入受管文本；不改变 ADAPTER_PROTOCOL_VERSION。
   */
  memory_injection?: MemoryInjection | null;
  /**
   * A8：本轮的工具通道。null/缺省 = 这家还没接通工具桥，注入模板已经
   * 明说工具不可用，适配器别再自己编一个通道出来。
   */
  tool_channel?: ToolChannelHandle | null;
  /** A8：memory_injection 这一轮是首投、增量还是不用投。缺省按 full 理解。 */
  injection_delivery?: InjectionDelivery;
}

export interface AdapterRun {
  events: AsyncIterable<AdapterEvent>;
  cancel(): Promise<void>;
}

export interface HarnessAdapter {
  readonly id: string;
  /** 必须等于 ADAPTER_PROTOCOL_VERSION，否则该适配器被隔离为 unsupported。 */
  readonly protocol_version: number;
  /**
   * A8：这个适配器真接了哪种工具通道。声明了，服务端才会为每轮签
   * capability、起桥、并在注入模板里列真工具；没声明（缺省）就当没接通，
   * 模板明说工具不可用。别先声明再慢慢接——那正是「教模型调不存在的
   * 工具」的老毛病。
   */
  readonly tool_channel?: "mcp_stdio" | "controlled_cli" | "none";
  /** 只读元数据。不得执行外部 CLI 的 --version。 */
  describe(): Promise<HarnessDescriptor>;
  run(input: AdapterRunInput): AdapterRun;
}
