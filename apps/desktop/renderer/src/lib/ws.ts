import type { NexusEvent, TeamEvent } from "@nexuscore/contracts";

/**
 * 后端 WebSocket 客户端（/ws?after_seq=<lastSeq>）。
 *
 * - 首次连接 / 断线重连都带上「目前已应用的最大 seq」，服务端重放缺失事件后发 ready；
 * - 断线后指数退避重连：0.5s → 1s → 2s → 4s → 8s（封顶）；
 * - 收到 ready 才上报 connected 并重置退避；处理 event / ready / pong；
 * - token 由 Vite 代理在服务端注入，浏览器侧 URL 不含 token。
 */

export type ConnectionStatus = "connecting" | "connected" | "disconnected";

export interface SocketMessageEvent {
  readonly data: unknown;
}

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: SocketMessageEvent) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface NexusSocketOptions {
  /** 返回当前已应用的最大事件 seq，用于拼接 after_seq。 */
  readonly getLastSeq: () => number;
  readonly onEvent: (event: NexusEvent) => void;
  readonly onReady: (info: { readonly head_seq: number }) => void;
  readonly onStatus: (status: ConnectionStatus) => void;
  readonly onPong?: () => void;
  /** 团队事件回调（M3）：`{"type":"team.event","event":TeamEvent}`。 */
  readonly onTeamEvent?: (event: TeamEvent) => void;
  readonly createSocket?: (url: string) => WebSocketLike;
  readonly buildUrl?: (afterSeq: number) => string;
  readonly backoffInitialMs?: number;
  readonly backoffMaxMs?: number;
  /** 心跳看门狗：发出 ping 后超过该时长仍未收到 pong 则判定半开并重连。 */
  readonly heartbeatTimeoutMs?: number;
}

export const DEFAULT_BACKOFF_INITIAL_MS = 500;
export const DEFAULT_BACKOFF_MAX_MS = 8000;
/** 默认心跳超时（ping 发出后 60s 内无 pong 视为网络半开）。 */
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 60_000;

const WS_OPEN = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 同源 /ws 地址：协议跟随页面（http → ws，https → wss）。 */
export function buildWsUrl(
  afterSeq: number,
  locationLike: { readonly protocol: string; readonly host: string },
): string {
  const protocol = locationLike.protocol === "https:" ? "wss" : "ws";
  const seq = Math.max(0, Math.trunc(afterSeq));
  return `${protocol}://${locationLike.host}/ws?after_seq=${seq}`;
}

function defaultBuildUrl(afterSeq: number): string {
  return buildWsUrl(afterSeq, window.location);
}

/** 把浏览器 WebSocket 适配成 WebSocketLike（仅用 on* 属性，便于测试替身）。 */
function createBrowserSocket(url: string): WebSocketLike {
  const native = new WebSocket(url);
  const adapter: WebSocketLike = {
    get readyState() {
      return native.readyState;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data: string) {
      native.send(data);
    },
    close(code?: number, reason?: string) {
      native.close(code, reason);
    },
  };
  native.onopen = () => adapter.onopen?.(null);
  native.onmessage = (event) => adapter.onmessage?.({ data: event.data });
  native.onclose = () => adapter.onclose?.(null);
  native.onerror = () => adapter.onerror?.(null);
  return adapter;
}

export function parseServerMessage(raw: unknown): unknown {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function isNexusEvent(value: unknown): value is NexusEvent {
  return (
    isRecord(value) &&
    typeof value["seq"] === "number" &&
    typeof value["session_id"] === "string" &&
    typeof value["type"] === "string" &&
    isRecord(value["data"])
  );
}

export function isTeamEventLike(value: unknown): value is TeamEvent {
  return (
    isRecord(value) &&
    typeof value["seq"] === "number" &&
    typeof value["team_id"] === "string" &&
    typeof value["ts"] === "string" &&
    typeof value["type"] === "string" &&
    isRecord(value["data"])
  );
}

export class NexusSocket {
  private readonly options: NexusSocketOptions;
  private socket: WebSocketLike | null = null;
  private status: ConnectionStatus = "disconnected";
  private attempt = 0;
  private stopped = true;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;

  constructor(options: NexusSocketOptions) {
    this.options = options;
  }

  getStatus(): ConnectionStatus {
    return this.status;
  }

  /** 当前正在使用的退避次数（测试 / 诊断用）。 */
  getAttempt(): number {
    return this.attempt;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.clearPongTimer();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const current = this.socket;
    this.socket = null;
    if (current !== null) {
      current.onopen = null;
      current.onmessage = null;
      current.onclose = null;
      current.onerror = null;
      try {
        current.close();
      } catch {
        /* 忽略关闭异常 */
      }
    }
    this.setStatus("disconnected");
  }

  /** 发送心跳（仅连接就绪时）；成功发出后启动 pong 看门狗。 */
  sendPing(): void {
    const current = this.socket;
    if (current === null || current.readyState !== WS_OPEN) return;
    try {
      current.send(JSON.stringify({ type: "ping" }));
    } catch {
      /* 忽略发送异常，断线由 close 事件兜底 */
      return;
    }
    if (this.pongTimer !== null) return;
    const timeout = this.options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      this.handleHeartbeatTimeout();
    }, timeout);
  }

  private clearPongTimer(): void {
    if (this.pongTimer !== null) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  /** 心跳超时：网络半开（socket 仍 OPEN 但服务端无响应）→ 主动断开并走既有退避重连。 */
  private handleHeartbeatTimeout(): void {
    if (this.stopped) return;
    const current = this.socket;
    // 递增 generation：旧 socket 后续回调一律忽略，保证只重连一次。
    this.generation += 1;
    this.socket = null;
    if (current !== null) {
      current.onopen = null;
      current.onmessage = null;
      current.onclose = null;
      current.onerror = null;
      try {
        current.close();
      } catch {
        /* 忽略关闭异常 */
      }
    }
    this.setStatus("disconnected");
    this.scheduleReconnect();
  }

  private open(): void {
    if (this.stopped) return;
    this.clearPongTimer();
    const generation = (this.generation += 1);
    const buildUrl = this.options.buildUrl ?? defaultBuildUrl;
    const createSocket = this.options.createSocket ?? createBrowserSocket;
    let url: string;
    try {
      url = buildUrl(this.options.getLastSeq());
    } catch {
      this.setStatus("disconnected");
      this.scheduleReconnect();
      return;
    }

    this.setStatus("connecting");
    let socket: WebSocketLike;
    try {
      socket = createSocket(url);
    } catch {
      this.setStatus("disconnected");
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.onmessage = (event) => {
      if (generation !== this.generation) return;
      this.handleMessage(event.data);
    };
    socket.onclose = () => {
      if (generation !== this.generation) return;
      this.clearPongTimer();
      this.socket = null;
      this.setStatus("disconnected");
      this.scheduleReconnect();
    };
    socket.onerror = () => {
      if (generation !== this.generation) return;
      // 浏览器在 error 之后通常会触发 close；主动 close 保证 close 一定发生。
      try {
        socket.close();
      } catch {
        /* 忽略 */
      }
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const initial = this.options.backoffInitialMs ?? DEFAULT_BACKOFF_INITIAL_MS;
    const max = this.options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
    const delay = Math.min(initial * 2 ** this.attempt, max);
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  private handleMessage(raw: unknown): void {
    const parsed = parseServerMessage(raw);
    if (!isRecord(parsed)) return;
    const type = parsed["type"];
    if (type === "event") {
      const event = parsed["event"];
      if (!isNexusEvent(event)) return;
      this.options.onEvent(event);
      return;
    }
    if (type === "ready") {
      const headSeq = typeof parsed["head_seq"] === "number" ? parsed["head_seq"] : 0;
      this.attempt = 0;
      this.setStatus("connected");
      this.options.onReady({ head_seq: headSeq });
      return;
    }
    if (type === "pong") {
      this.clearPongTimer();
      this.options.onPong?.();
      return;
    }
    if (type === "team.event") {
      const event = parsed["event"];
      if (isTeamEventLike(event)) this.options.onTeamEvent?.(event);
      return;
    }
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.options.onStatus(status);
  }
}
