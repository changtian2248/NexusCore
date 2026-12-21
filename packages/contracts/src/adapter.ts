import type { HarnessDescriptor } from "./harness.js";
import type { EventDataMap, EventType } from "./events.js";
import type { MemoryInjection } from "./nxm/tools.js";
import type { ApprovalCallback, ResolvedPermission } from "./approvals.js";
import type { ModelCatalogEntry } from "./contract-v2.js";

/** 由 server 统一收口的事件类型，适配器不得产出。 */
export const SERVER_OWNED_EVENT_TYPES = [
  "session.updated",
  "user.message",
  "turn.started",
  "turn.completed",
  // A7：审批条目由服务端的审批服务落库后发，适配器不许自己编。
  "approval.requested",
  "approval.decided",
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
  /** B9：用户批过的受管 MCP 工具全名（mcp__<server>__<tool>），适配器一并放行。 */
  extra_allowed_tools?: string[];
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
   * A4：会话绑了执行器实例时，服务端在轮次开始前备好的运行上下文。
   *
   * 明文凭据只活在 `env` 里、只活这一轮：适配器把它并进白名单组装的
   * 子进程环境，不许写日志、事件、argv 或持久文件。没绑实例的旧会话
   * 这里是 null，适配器走原来的受管目录，行为不变。
   */
  instance_run?: InstanceRunContext | null;
  /**
   * A8：本轮的工具通道。null/缺省 = 这家还没接通工具桥，注入模板已经
   * 明说工具不可用，适配器别再自己编一个通道出来。
   */
  tool_channel?: ToolChannelHandle | null;
  /** A8：memory_injection 这一轮是首投、增量还是不用投。缺省按 full 理解。 */
  injection_delivery?: InjectionDelivery;
  /**
   * A7：运行前解析好的权限（预设→这家的原生旗、审批通道、降级说明）。
   * runtime 每轮必给；适配器照着拼旗，不许再自己猜默认值——Codex 以前
   * 「没指定就 workspace-write + 永不询问」就是这么来的（BUG-A7-1）。
   * permission_mode 保留为会话里存的原始选择（预设名或旧原生档位）。
   * 裸建单测没给时，适配器按最严的旧行为处理，不许默认放行。
   */
  permission?: ResolvedPermission | null;
  /**
   * A7：原生审批回调。适配器收到原生审批请求（Codex app-server RPC
   * 等）时翻成统一形状调它，promise 挂着期间轮次是 waiting_approval；
   * 决定回来必须真回给原生进程。null/缺省 = 没有审批服务在场，
   * 一律拒绝，绝不自动同意。
   */
  approval?: ApprovalCallback | null;
  /** 第三阶段接缝：这一轮现在挂在审批上没有。公共运行时的总时限靠它暂停——人走开不该判轮次死。 */
  approval_waiting?: () => boolean;
  /**
   * D3：本轮真要原生投递的图片附件。文本附件 runtime 已经内联进
   * text 了；这里只给图片，且只给探针实测有原生通道的家
   * （Claude/cc-haha 的 stream-json 图片块、mcode 的 --file）。
   * DSH/Hermes 走工作区文件加读图工具，runtime 在 text 里写清路径，
   * 这里为空。managed_path 是数据目录里的受管副本。
   */
  attachments?: { id: string; name: string; media_type: string; managed_path: string; sha256: string }[];
}

/**
 * 第六阶段：这一轮的供应商事实。DSH 要靠它现生成每轮的 Cordis patch，
 * Hermes 要知道 config.yaml 里命名供应商叫什么，所以光给 env 不够。
 * 这里故意没有凭据字段：明文只活在 `InstanceRunContext.env` 的专用
 * 变量里（或 mcode 那份轮次物化的受限配置里），这个对象可以安全地
 * 进诊断和测试断言。
 */
export interface ProviderRunContext {
  provider_id: string;
  name: string;
  protocol: string;
  base_url: string | null;
  official: boolean;
  /** 这家原生配置里用的稳定标识（Hermes providers.<id>、DSH patch 的 provider、mcode slug）。 */
  native_id: string;
  models: ModelCatalogEntry[];
}

export interface InstanceRunContext {
  instance_id: string;
  provider_id: string;
  provider_protocol: string;
  /** 解析后的实例 home；home 由槽位决定（dsh）时为 null。Hermes 是隔离配置/会话加共享安装依赖，agy 是受管 HOME/USERPROFILE。 */
  home_path: string | null;
  /**
   * 实例声明变量 + 供应商注入（Base URL、代理、凭据）。不含基础白名单——
   * 基础部分由适配器用 assembleChildEnv 现组，免得两处各维护一份白名单。
   */
  env: Record<string, string>;
  /** 实例/供应商默认模型，会话自己没选模型时适配器用它。 */
  model: string | null;
  /** 已应用的受管配置文件绝对路径（如 cc-haha 的 settings.json）。 */
  config_files: string[];
  /** 这次注入做不到/降级了什么，适配器可以进诊断，不许静默吞。 */
  notes: string[];
  /**
   * 实例/供应商设的超时（A5 设置，A9 公共运行时消费）。适配器是进程不是
   * HTTP 请求，能强制的只有整轮上限；等审批的时间不算。null/缺省 = 各家
   * 自己的默认（多数不设总时限，长任务靠用户取消和预算闸）。
   */
  run_timeout_ms?: number | null;
  /**
   * 实例/供应商设的重试次数（A5 设置）。适配器自己不重试——runtime
   * 拿它定原生续接连败几次才降级新建，团队 worker 拿它封顶唤醒重试。
   * 哪类错误可重试由断路器那套分类说了算，这个数只是上限。
   * null/缺省 = 默认两次。
   */
  run_retries?: number | null;
  /** 供应商事实（不含凭据）。旧调用方和裸建单测可以不给。 */
  provider_run?: ProviderRunContext | null;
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
  /**
   * 同步给出探测到的真入口（槽位、手选路径、默认位置都算），给官方
   * 登录拉起用。只查 PATH 会把「一键装在槽位里」判成没安装。只读，
   * 不执行任何东西；没实现的家登录仍走 PATH。
   */
  detected_executable?(): { command: string; prefix: string[] } | null;
  /** 官方模型目录（能免登录现拉的家才实现）。失败回空和原因，不抛到设置页。 */
  official_model_catalog?(): Promise<{ entries: ModelCatalogEntry[]; unavailable_reason: string | null }>;
  run(input: AdapterRunInput): AdapterRun;
}
