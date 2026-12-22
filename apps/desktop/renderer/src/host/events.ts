/**
 * Host 侧 WebSocket 事件转发器（docs/UI_PACK_SPEC.md §6.2 / §7）。
 * 同源连接 `/ws?after_seq=0`，把 event / team.event / mission.event 帧转发给 HostBridge；
 * 断线指数退避重连（500ms → 8s 上限）；WebSocket 不存在时静默降级。
 */
import type { UiPackBridgeChannel } from "@nexuscore/contracts";

export interface HostEventSourceOptions {
  onEvent: (channel: UiPackBridgeChannel, event: unknown) => void;
  onStatusChange?: (status: "connecting" | "open" | "closed") => void;
}

export interface HostEventSource {
  close(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createHostEventSource(options: HostEventSourceOptions): HostEventSource {
  const noop: HostEventSource = { close: () => undefined };
  if (typeof window === "undefined" || typeof WebSocket === "undefined") return noop;

  let closed = false;
  let socket: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = 500;
  let lastSeq = 0;
  const maxDelay = 8000;
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const url = () => `${protocol}//${window.location.host}/ws?after_seq=${lastSeq}`;

  const advanceSeq = (candidate: unknown): void => {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > lastSeq) {
      lastSeq = Math.trunc(candidate);
    }
  };

  function notifyStatus(status: "connecting" | "open" | "closed"): void {
    try {
      options.onStatusChange?.(status);
    } catch {
      // 状态回调异常不影响转发器
    }
  }

  function scheduleReconnect(): void {
    if (closed || retryTimer !== null) return;
    const delay = retryDelay;
    retryDelay = Math.min(retryDelay * 2, maxDelay);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
  }

  function connect(): void {
    if (closed) return;
    if (typeof WebSocket === "undefined") return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url());
    } catch {
      scheduleReconnect();
      return;
    }
    socket = ws;
    notifyStatus("connecting");

    ws.onopen = () => {
      if (closed || socket !== ws) return;
      retryDelay = 500;
      notifyStatus("open");
    };

    ws.onmessage = (event: MessageEvent) => {
      if (closed || socket !== ws) return;
      try {
        const raw: string = typeof event.data === "string" ? event.data : String(event.data);
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed)) return;
        const type = parsed["type"];
        advanceSeq(parsed["seq"]);
        advanceSeq(parsed["head_seq"]);
        const payload = parsed["event"];
        if (isRecord(payload)) advanceSeq(payload["seq"]);
        if (type === "event") {
          options.onEvent("session", payload);
        } else if (type === "team.event") {
          options.onEvent("team", payload);
        } else if (type === "mission.event") {
          options.onEvent("mission", payload);
        }
        // ready / pong / ack 等其它帧忽略
      } catch {
        // 非法帧忽略，绝不影响宿主
      }
    };

    ws.onerror = () => {
      // 错误后浏览器会触发 onclose，由 onclose 统一安排重连
    };

    ws.onclose = () => {
      if (closed || socket !== ws) return;
      socket = null;
      notifyStatus("closed");
      scheduleReconnect();
    };
  }

  connect();

  return {
    close(): void {
      if (closed) return;
      closed = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      const ws = socket;
      socket = null;
      if (ws !== null) {
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          ws.close();
        } catch {
          // 关闭异常忽略
        }
      }
    },
  };
}
