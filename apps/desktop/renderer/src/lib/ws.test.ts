import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NexusEvent } from "@nexuscore/contracts";
import {
  buildWsUrl,
  NexusSocket,
  type ConnectionStatus,
  type SocketMessageEvent,
  type WebSocketLike,
} from "./ws.js";

class FakeSocket implements WebSocketLike {
  readyState = 0; // CONNECTING
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: SocketMessageEvent) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];
  closed = false;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.(null);
  }

  // ---- 测试驱动 ----
  open(): void {
    this.readyState = 1;
    this.onopen?.(null);
  }

  emit(payload: unknown): void {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    this.onmessage?.({ data });
  }

  drop(): void {
    this.readyState = 3;
    this.onclose?.(null);
  }

  fail(): void {
    this.onerror?.(null);
  }
}

function makeEvent(seq: number, text = "片段"): NexusEvent {
  return {
    seq,
    session_id: "s1",
    turn_id: "t1",
    ts: "2026-12-17T00:00:00.000Z",
    type: "item.text.delta",
    data: { item_id: "t1:text:0", delta: text },
  };
}

interface Harness {
  readonly socket: NexusSocket;
  readonly sockets: FakeSocket[];
  readonly events: NexusEvent[];
  readonly readies: number[];
  readonly statuses: ConnectionStatus[];
  readonly pongs: number[];
  lastSeq: number;
}

function createHarness(options: { heartbeatTimeoutMs?: number } = {}): Harness {
  const sockets: FakeSocket[] = [];
  const events: NexusEvent[] = [];
  const readies: number[] = [];
  const statuses: ConnectionStatus[] = [];
  const pongs: number[] = [];
  const harness: Harness = {
    socket: null as unknown as NexusSocket,
    sockets,
    events,
    readies,
    statuses,
    pongs,
    lastSeq: 0,
  };
  const socket = new NexusSocket({
    getLastSeq: () => harness.lastSeq,
    onEvent: (event) => events.push(event),
    onReady: (info) => readies.push(info.head_seq),
    onStatus: (status) => statuses.push(status),
    onPong: () => pongs.push(pongs.length + 1),
    createSocket: (url) => {
      const fake = new FakeSocket(url);
      sockets.push(fake);
      return fake;
    },
    buildUrl: (afterSeq) => `ws://test.local/ws?after_seq=${afterSeq}`,
    ...(options.heartbeatTimeoutMs === undefined
      ? {}
      : { heartbeatTimeoutMs: options.heartbeatTimeoutMs }),
  });
  (harness as { socket: NexusSocket }).socket = socket;
  return harness;
}

describe("ws：连接、重放与指数退避重连", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("buildWsUrl：协议跟随页面且带 after_seq（负数归零）", () => {
    expect(buildWsUrl(0, { protocol: "http:", host: "localhost:5173" })).toBe(
      "ws://localhost:5173/ws?after_seq=0",
    );
    expect(buildWsUrl(42, { protocol: "https:", host: "app.local" })).toBe(
      "wss://app.local/ws?after_seq=42",
    );
    expect(buildWsUrl(-5, { protocol: "http:", host: "localhost:5173" })).toBe(
      "ws://localhost:5173/ws?after_seq=0",
    );
  });

  it("连接后：先重放事件再 ready；收到 ready 才上报 connected；处理 event / pong / 非法消息", () => {
    const h = createHarness();
    h.socket.start();
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0]?.url).toBe("ws://test.local/ws?after_seq=0");
    expect(h.statuses).toEqual(["connecting"]);

    const first = h.sockets[0]!;
    first.open();
    expect(h.statuses).toEqual(["connecting"]); // open ≠ ready，仍是 connecting

    // 服务端顺序：先重放 event，再发 ready
    first.emit({ type: "event", event: makeEvent(1) });
    expect(h.events.map((e) => e.seq)).toEqual([1]);
    first.emit({ type: "ready", head_seq: 1 });
    expect(h.readies).toEqual([1]);
    expect(h.statuses).toEqual(["connecting", "connected"]);

    // 非法消息与未知类型被忽略
    first.emit("not json");
    first.emit({ type: "mystery" });
    first.emit({ type: "event", event: { seq: "x" } });
    expect(h.events).toHaveLength(1);

    first.emit({ type: "pong" });
    expect(h.pongs).toHaveLength(1);

    h.socket.stop();
  });

  it("断线后指数退避重连 0.5s→1s→2s→4s→8s 封顶，重连 URL 带最新 lastSeq", () => {
    const h = createHarness();
    h.socket.start();
    const first = h.sockets[0]!;
    first.open();
    first.emit({ type: "ready", head_seq: 3 });

    // 应用了 seq 7 后断线
    h.lastSeq = 7;
    first.drop();
    expect(h.statuses[h.statuses.length - 1]).toBe("disconnected");

    // 500ms 内不重连，满 500ms 建新连接
    vi.advanceTimersByTime(499);
    expect(h.sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(h.sockets).toHaveLength(2);
    expect(h.sockets[1]?.url).toBe("ws://test.local/ws?after_seq=7");
    expect(h.statuses[h.statuses.length - 1]).toBe("connecting");

    // 后续连接尚未 ready 就失败：退避 1s → 2s → 4s → 8s → 仍 8s
    const expectedDelays = [1000, 2000, 4000, 8000, 8000];
    for (const delay of expectedDelays) {
      const current = h.sockets[h.sockets.length - 1]!;
      const before = h.sockets.length;
      current.fail(); // error → 主动 close → onclose → 计划重连
      vi.advanceTimersByTime(delay - 1);
      expect(h.sockets).toHaveLength(before);
      vi.advanceTimersByTime(1);
      expect(h.sockets).toHaveLength(before + 1);
    }

    // 新连接 ready 后重置退避：再次断线只等 500ms
    const latest = h.sockets[h.sockets.length - 1]!;
    latest.open();
    latest.emit({ type: "ready", head_seq: 12 });
    expect(h.statuses[h.statuses.length - 1]).toBe("connected");
    const countBefore = h.sockets.length;
    latest.drop();
    vi.advanceTimersByTime(500);
    expect(h.sockets).toHaveLength(countBefore + 1);
    expect(h.sockets[h.sockets.length - 1]?.url).toBe("ws://test.local/ws?after_seq=7");

    h.socket.stop();
  });

  it("重连成功：带 after_seq 的 URL 接续并重放缺失事件，之后进入 connected", () => {
    const h = createHarness();
    h.socket.start();
    const first = h.sockets[0]!;
    first.open();
    first.emit({ type: "event", event: makeEvent(1) });
    first.emit({ type: "event", event: makeEvent(2) });
    first.emit({ type: "ready", head_seq: 2 });
    h.lastSeq = 2;

    first.drop();
    vi.advanceTimersByTime(500);
    const second = h.sockets[1]!;
    expect(second.url).toBe("ws://test.local/ws?after_seq=2");
    second.open();
    second.emit({ type: "event", event: makeEvent(3, "断线期间") });
    h.lastSeq = 3;
    second.emit({ type: "event", event: makeEvent(4, "恢复后") });
    h.lastSeq = 4;
    second.emit({ type: "ready", head_seq: 4 });

    expect(h.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(h.readies).toEqual([2, 4]);
    expect(h.statuses[h.statuses.length - 1]).toBe("connected");
    h.socket.stop();
  });

  it("stop() 后不再重连，当前 socket 被关闭且迟到回调被忽略", () => {
    const h = createHarness();
    h.socket.start();
    const first = h.sockets[0]!;
    first.open();
    first.emit({ type: "ready", head_seq: 0 });

    h.socket.stop();
    expect(first.closed).toBe(true);
    expect(h.statuses[h.statuses.length - 1]).toBe("disconnected");
    const statusCount = h.statuses.length;

    // 即使误触发回调也不再处理
    first.emit({ type: "event", event: makeEvent(1) });
    expect(h.events).toHaveLength(0);

    vi.advanceTimersByTime(60_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.statuses).toHaveLength(statusCount);
  });

  it("sendPing 仅在连接就绪时发送 ping 文本；重复 start 不产生第二个连接", () => {
    const h = createHarness();
    h.socket.start();
    h.socket.start();
    expect(h.sockets).toHaveLength(1);
    const first = h.sockets[0]!;
    // 尚未 open：发送被忽略
    h.socket.sendPing();
    expect(first.sent).toEqual([]);
    first.open();
    h.socket.sendPing();
    expect(first.sent).toEqual([JSON.stringify({ type: "ping" })]);
    h.socket.stop();
  });

  it("心跳看门狗：ping 后超时未收到 pong（网络半开）→ 主动断开并按退避重连", () => {
    const h = createHarness({ heartbeatTimeoutMs: 30 });
    h.socket.start();
    const first = h.sockets[0]!;
    first.open();
    first.emit({ type: "ready", head_seq: 1 });
    expect(h.statuses[h.statuses.length - 1]).toBe("connected");

    h.socket.sendPing();
    expect(first.sent).toEqual([JSON.stringify({ type: "ping" })]);

    // 超时前不动作；超过看门狗窗口即判定半开
    vi.advanceTimersByTime(29);
    expect(h.statuses[h.statuses.length - 1]).toBe("connected");
    vi.advanceTimersByTime(1);
    expect(h.statuses[h.statuses.length - 1]).toBe("disconnected");
    expect(first.closed).toBe(true);

    // 退避 500ms 后建立新连接
    vi.advanceTimersByTime(500);
    expect(h.sockets).toHaveLength(2);
    expect(h.statuses[h.statuses.length - 1]).toBe("connecting");

    // 新连接 ready 后心跳恢复正常
    const second = h.sockets[1]!;
    second.open();
    second.emit({ type: "ready", head_seq: 1 });
    expect(h.statuses[h.statuses.length - 1]).toBe("connected");
    h.socket.sendPing();
    expect(second.sent).toEqual([JSON.stringify({ type: "ping" })]);
    second.emit({ type: "pong" });
    vi.advanceTimersByTime(1000);
    expect(h.sockets).toHaveLength(2);
    expect(h.statuses[h.statuses.length - 1]).toBe("connected");

    h.socket.stop();
  });

  it("心跳看门狗：超时前收到 pong → 不重连、状态保持 connected", () => {
    const h = createHarness({ heartbeatTimeoutMs: 30 });
    h.socket.start();
    const first = h.sockets[0]!;
    first.open();
    first.emit({ type: "ready", head_seq: 0 });

    h.socket.sendPing();
    vi.advanceTimersByTime(20);
    first.emit({ type: "pong" });
    expect(h.pongs).toHaveLength(1);

    vi.advanceTimersByTime(10_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.statuses[h.statuses.length - 1]).toBe("connected");
    expect(first.closed).toBe(false);

    h.socket.stop();
  });

  it("心跳看门狗：stop() 后推进定时器不再触发重连或状态变化", () => {
    const h = createHarness({ heartbeatTimeoutMs: 30 });
    h.socket.start();
    const first = h.sockets[0]!;
    first.open();
    first.emit({ type: "ready", head_seq: 0 });
    h.socket.sendPing();

    h.socket.stop();
    const statusCount = h.statuses.length;
    vi.advanceTimersByTime(60_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.statuses).toHaveLength(statusCount);
    expect(h.statuses[h.statuses.length - 1]).toBe("disconnected");
  });
});
