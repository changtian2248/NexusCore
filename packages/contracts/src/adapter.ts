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
