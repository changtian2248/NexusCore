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
}

export interface InstanceRunContext {
  instance_id: string;
  provider_id: string;
  provider_protocol: string;
  /** 解析后的实例 home；这家隔离不了（Hermes/AG）或 home 由槽位决定（dsh）时为 null。 */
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
}

export interface AdapterRun {
  events: AsyncIterable<AdapterEvent>;
  cancel(): Promise<void>;
}

export interface HarnessAdapter {
  readonly id: string;
  /** 必须等于 ADAPTER_PROTOCOL_VERSION，否则该适配器被隔离为 unsupported。 */
  readonly protocol_version: number;
  /** 只读元数据。不得执行外部 CLI 的 --version。 */
  describe(): Promise<HarnessDescriptor>;
  run(input: AdapterRunInput): AdapterRun;
}
