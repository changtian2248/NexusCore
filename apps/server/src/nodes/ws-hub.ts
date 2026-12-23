/**
 * 阶段 1：/node/ws 双向版本化节点传输 Hub。
 *
 * 安全约束：
 * - 仅接受已配对设备的 nxd_ 凭据（拒绝静态主人令牌、轮次凭据、已撤销设备令牌）。
 * - 撤销设备信任时立即断开对应在线 WebSocket（关闭码 4003）。
 * - 事件重放严格按 target_node_id === actor.nodeId 过滤，绝不跨设备泄露事件。
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import {
  DEFAULT_RECONNECT_POLICY,
  ERROR_CODES,
  NODE_PROTOCOL_VERSION,
  negotiateNodeProtocolVersion,
  nodeWsFrameSchema,
  type NodeProtocolEvent,
  type NodeRpcMethod,
  type NodeRpcRequest,
  type NodeWsWelcome,
} from "@nexuscore/contracts";
import { WebSocketServer, type WebSocket } from "ws";
import type { Actor, IdentityService } from "../identity.js";
import type { NodeService } from "./service.js";

const HEARTBEAT_INTERVAL_MS = 30_000;

interface ConnectedNodeSocket {
  ws: WebSocket;
  actor: Extract<Actor, { kind: "remote-device" }>;
  welcomed: boolean;
  sentUpTo: number;
}

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
  peerId: string;
}

export class NodeWsHub {
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly socketsByPeer = new Map<string, Set<ConnectedNodeSocket>>();
  private readonly pendingCalls = new Map<string, PendingRpcCall>();
  private readonly unsubEvents: () => void;
  private readonly unsubRevoked: () => void;
  private readonly heartbeatTimer: NodeJS.Timeout;

  constructor(
    private readonly nodes: NodeService,
    private readonly identity: IdentityService,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {
    this.unsubEvents = this.nodes.subscribeEvents((event) => {
      this.broadcastEvent(event);
    });
    this.unsubRevoked = this.nodes.onPeerRevoked((peer, reason) => {
      this.disconnectPeer(peer.id, 4003, reason);
    });
    this.heartbeatTimer = setInterval(() => {
      const frame = JSON.stringify({ v: NODE_PROTOCOL_VERSION, kind: "ping", ts: this.now() });
      for (const set of this.socketsByPeer.values()) {
        for (const conn of set) {
          if (conn.ws.readyState === conn.ws.OPEN) {
            try {
              conn.ws.send(frame);
            } catch {
              // 忽略断开竞态
            }
          }
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    if (typeof this.heartbeatTimer.unref === "function") this.heartbeatTimer.unref();
  }

  isPeerOnline(peerId: string): boolean {
    const set = this.socketsByPeer.get(peerId);
    if (!set) return false;
    for (const conn of set) {
      if (conn.ws.readyState === conn.ws.OPEN) return true;
    }
    return false;
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, hostHeaderFallback: string): void {
    const url = new URL(request.url ?? "/", `http://${hostHeaderFallback}`);
    const authHeader = request.headers.authorization;
    const queryToken = url.searchParams.get("token");
    const bearer =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader
        : queryToken
          ? `Bearer ${queryToken}`
          : undefined;
    const actor = this.identity.authenticate(bearer);
    if (actor === null || actor.kind !== "remote-device") {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const afterRaw = url.searchParams.get("after_node_seq") ?? "0";
    const afterSeq = Number(afterRaw);
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.registerSocket(ws, actor, afterSeq);
    });
  }

  private registerSocket(ws: WebSocket, actor: Extract<Actor, { kind: "remote-device" }>, initialAfterSeq: number): void {
    const conn: ConnectedNodeSocket = { ws, actor, welcomed: false, sentUpTo: initialAfterSeq };
    let set = this.socketsByPeer.get(actor.id);
    if (!set) {
      set = new Set();
      this.socketsByPeer.set(actor.id, set);
    }
    set.add(conn);
    this.nodes.recordPeerSeen(actor.id, undefined, true);

    ws.on("error", () => {
      // 客户端异常断连不应导致进程崩溃。
    });

    ws.on("close", () => {
      const currentSet = this.socketsByPeer.get(actor.id);
      if (currentSet) {
        currentSet.delete(conn);
        if (currentSet.size === 0) {
          this.socketsByPeer.delete(actor.id);
          this.nodes.recordPeerSeen(actor.id, undefined, false);
          for (const [id, pending] of this.pendingCalls) {
            if (pending.peerId === actor.id) {
              clearTimeout(pending.timer);
              this.pendingCalls.delete(id);
              pending.reject(new Error(`节点 ${actor.id} 已断开连接`));
            }
          }
        }
      }
    });

    ws.on("message", (raw) => {
      void this.onMessage(conn, raw);
    });
  }

  private async onMessage(conn: ConnectedNodeSocket, raw: unknown): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(String(raw));
    } catch {
      return;
    }
    const parsed = nodeWsFrameSchema.safeParse(json);
    if (!parsed.success) {
      const rawObj = json !== null && typeof json === "object" ? (json as Record<string, unknown>) : {};
      if (rawObj["kind"] === "rpc.request") {
        const errResp = await this.nodes.handleRpcRequest(conn.actor, json);
        this.sendJson(conn.ws, errResp);
      }
      return;
    }
    const frame = parsed.data;
    switch (frame.kind) {
      case "node.hello": {
        const negotiated = negotiateNodeProtocolVersion(frame.supported_protocol_versions);
        if (negotiated === null || frame.node_id !== conn.actor.nodeId) {
          conn.ws.close(4002, frame.node_id !== conn.actor.nodeId ? "node_id_mismatch" : "protocol_incompatible");
          return;
        }
        conn.sentUpTo = Math.max(conn.sentUpTo, frame.after_node_seq);
        conn.welcomed = true;
        if (frame.capabilities) {
          this.nodes.recordPeerSeen(conn.actor.id, frame.capabilities, true);
        }
        const welcome: NodeWsWelcome = {
          v: NODE_PROTOCOL_VERSION,
          kind: "node.welcome",
          negotiated_version: negotiated,
          server_node: this.nodes.localNode(),
          peer_id: conn.actor.id,
          head_seq: this.nodes.headEventSeq(),
          heartbeat_interval_ms: HEARTBEAT_INTERVAL_MS,
          reconnect_policy: DEFAULT_RECONNECT_POLICY,
          ts: this.now(),
        };
        this.sendJson(conn.ws, welcome);
        // 严格只重放 target_node_id === conn.actor.nodeId 的事件，杜绝跨设备泄露。
        const missed = this.nodes.replayEvents(conn.sentUpTo, 500, conn.actor.nodeId);
        for (const event of missed) {
          if (conn.ws.readyState !== conn.ws.OPEN) break;
          this.sendJson(conn.ws, event);
          conn.sentUpTo = Math.max(conn.sentUpTo, event.seq);
        }
        break;
      }
      case "ping":
        this.sendJson(conn.ws, { v: NODE_PROTOCOL_VERSION, kind: "pong", ts: this.now() });
        break;
      case "pong":
        this.nodes.recordPeerSeen(conn.actor.id);
        break;
      case "rpc.request": {
        const response = await this.nodes.handleRpcRequest(conn.actor, frame);
        this.sendJson(conn.ws, response);
        break;
      }
      case "rpc.response": {
        const pending = this.pendingCalls.get(frame.id);
        if (pending && pending.peerId === conn.actor.id) {
          clearTimeout(pending.timer);
          this.pendingCalls.delete(frame.id);
          pending.resolve(frame.result);
        }
        break;
      }
      case "rpc.error": {
        const pending = this.pendingCalls.get(frame.id);
        if (pending && pending.peerId === conn.actor.id) {
          clearTimeout(pending.timer);
          this.pendingCalls.delete(frame.id);
          const err = new Error(`[${frame.error.code}] ${frame.error.message}`);
          pending.reject(err);
        }
        break;
      }
      default:
        break;
    }
  }

  private broadcastEvent(event: NodeProtocolEvent): void {
    if (event.target_node_id === null) return; // 主人面内部事件绝不下发到远端设备
    for (const set of this.socketsByPeer.values()) {
      for (const conn of set) {
        if (conn.actor.nodeId !== event.target_node_id) continue;
        if (!conn.welcomed || event.seq <= conn.sentUpTo) continue;
        if (conn.ws.readyState !== conn.ws.OPEN) continue;
        this.sendJson(conn.ws, event);
        conn.sentUpTo = event.seq;
      }
    }
  }

  /** 向在线的对端节点发起版本化 RPC 调用（例如桌面端向手机发起操控请求或停止指令）。 */
  async callPeer(
    peerId: string,
    method: NodeRpcMethod,
    params: Record<string, unknown> = {},
    timeoutMs = 10_000,
  ): Promise<unknown> {
    const set = this.socketsByPeer.get(peerId);
    let target: ConnectedNodeSocket | undefined;
    if (set) {
      for (const conn of set) {
        if (conn.ws.readyState === conn.ws.OPEN) {
          target = conn;
          break;
        }
      }
    }
    if (!target) {
      throw new Error(`[${ERROR_CODES.NODE_OFFLINE}] 节点 ${peerId} 当前离线`);
    }
    const id = `rpc_${randomUUID()}`;
    const frame: NodeRpcRequest = {
      v: NODE_PROTOCOL_VERSION,
      kind: "rpc.request",
      id,
      method,
      params,
      ts: this.now(),
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(id);
        reject(new Error(`[${ERROR_CODES.NODE_RPC_FAILED}] 节点 RPC ${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      this.pendingCalls.set(id, { resolve, reject, timer, peerId });
      try {
        this.sendJson(target.ws, frame);
      } catch (error) {
        clearTimeout(timer);
        this.pendingCalls.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  disconnectPeer(peerId: string, code = 4003, reason = "trust_revoked"): void {
    const set = this.socketsByPeer.get(peerId);
    if (set) {
      for (const conn of set) {
        try {
          conn.ws.close(code, reason.slice(0, 100));
        } catch {
          // 忽略关闭竞态
        }
      }
    }
    for (const [id, pending] of this.pendingCalls) {
      if (pending.peerId === peerId) {
        clearTimeout(pending.timer);
        this.pendingCalls.delete(id);
        pending.reject(new Error(`节点连接已关闭：${reason}`));
      }
    }
  }

  private sendJson(ws: WebSocket, payload: unknown): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  close(): void {
    clearInterval(this.heartbeatTimer);
    this.unsubEvents();
    this.unsubRevoked();
    for (const [id, pending] of this.pendingCalls) {
      clearTimeout(pending.timer);
      this.pendingCalls.delete(id);
      pending.reject(new Error("节点传输层正在关闭"));
    }
    for (const set of this.socketsByPeer.values()) {
      for (const conn of set) {
        try {
          conn.ws.close(1001, "server_shutdown");
        } catch {
          // 忽略关闭竞态
        }
      }
    }
    this.socketsByPeer.clear();
    this.wss.close();
  }
}
