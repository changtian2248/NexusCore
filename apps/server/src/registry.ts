import {
  ADAPTER_PROTOCOL_VERSION,
  type HarnessAdapter,
  type HarnessDescriptor,
} from "@nexuscore/contracts";
import { applyHonestState } from "./honest-state.js";

export interface RegisteredAdapter {
  adapter: HarnessAdapter;
  /** describe() 失败或协议版本不符时的降级描述；正常时为 null。 */
  fallback: HarnessDescriptor | null;
}

function unsupported(id: string, reason: string): HarnessDescriptor {
  return {
    id,
    name: id,
    description: "",
    installed: false,
    version: null,
    auth_state: "unknown",
    install_state: "unsupported",
    availability: "unsupported",
    unavailable_reason: reason,
    capabilities: {
      streaming: false,
      resume: false,
      cancel: false,
      models: false,
      slots: false,
      profiles: false,
      permission_modes: [],
      efforts: [],
    },
    models: [],
  };
}

/** 适配器注册表。加载失败只隔离自己，不影响其它适配器。 */
export class AdapterRegistry {
  private readonly entries = new Map<string, RegisteredAdapter>();

  register(adapter: HarnessAdapter): void {
    if (this.entries.has(adapter.id)) {
      throw new Error(`适配器 ${adapter.id} 已注册`);
    }
    let fallback: HarnessDescriptor | null = null;
    if (adapter.protocol_version !== ADAPTER_PROTOCOL_VERSION) {
      fallback = unsupported(
        adapter.id,
        `协议版本 ${adapter.protocol_version} 与服务端 ${ADAPTER_PROTOCOL_VERSION} 不兼容`,
      );
    }
    this.entries.set(adapter.id, { adapter, fallback });
  }

  ids(): string[] {
    return [...this.entries.keys()];
  }

  get(id: string): RegisteredAdapter | undefined {
    return this.entries.get(id);
  }

  async describeAll(): Promise<HarnessDescriptor[]> {
    const out: HarnessDescriptor[] = [];
    for (const entry of this.entries.values()) {
      out.push(await this.describe(entry));
    }
    return out;
  }

  async describe(entry: RegisteredAdapter): Promise<HarnessDescriptor> {
    // A1：每条出站描述都过诚实状态收口，适配器自报的 ready/推荐一律不算数。
    if (entry.fallback) return applyHonestState(entry.fallback);
    try {
      return applyHonestState(await entry.adapter.describe());
    } catch (error) {
      const message = error instanceof Error ? error.message : "describe() 失败";
      return applyHonestState(unsupported(entry.adapter.id, message));
    }
  }
}
