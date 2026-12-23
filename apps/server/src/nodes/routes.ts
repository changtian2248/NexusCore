/**
 * 阶段 1：多端节点管理路由（主人面 /api/v1/nodes/*）与远端节点协议入口（/api/v1/node-rpc/*）。
 */
import type { FastifyInstance } from "fastify";
import {
  ERROR_CODES,
  NODE_PAIR_POLL_TOKEN_HEADER,
  NODE_PROTOCOL_VERSION,
  addManualNodeBodySchema,
  approvePairRequestBodySchema,
  createPairInviteBodySchema,
  loc,
  nodeHttpRpcCallSchema,
  patchLocalNodeBodySchema,
  patchNodePeerBodySchema,
  rejectPairRequestBodySchema,
  revokeNodePeerBodySchema,
  submitPairRequestBodySchema,
  updateReconnectStateBodySchema,
} from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import type { Actor } from "../identity.js";
import type { NodeService } from "./service.js";
import type { NodeWsHub } from "./ws-hub.js";

function parseBody<T>(schema: { safeParse: (input: unknown) => { success: true; data: T } | { success: false; error: { issues: unknown[] } } }, raw: unknown): T {
  const res = schema.safeParse(raw ?? {});
  if (!res.success) {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc("请求参数校验失败", "Request validation failed"),
      loc("检查请求体字段与协议版本", "Check request body fields and protocol version"),
      { issues: res.error.issues.slice(0, 8) },
    );
  }
  return res.data;
}

function actorOf(request: unknown): Actor {
  const actor = (request as { nxcActor?: Actor }).nxcActor;
  if (actor === undefined) throw new Error("请求未经过鉴权钩子");
  return actor;
}

export function registerNodeRoutes(app: FastifyInstance, nodes: NodeService, wsHub?: NodeWsHub): void {
  /* --------------------------------------------------- 主人面管理接口 */

  app.get("/api/v1/nodes/self", async () => ({ node: nodes.localNode() }));

  app.patch("/api/v1/nodes/self", async (request) => {
    const body = parseBody(patchLocalNodeBodySchema, request.body);
    return { node: nodes.updateLocalNode(body) };
  });

  app.get("/api/v1/nodes/peers", async () => ({
    peers: nodes.listPeers().map((peer) => ({
      ...peer,
      online: wsHub?.isPeerOnline(peer.id) ?? peer.connection_state === "connected",
    })),
  }));

  app.post("/api/v1/nodes/peers", async (request) => {
    const body = parseBody(addManualNodeBodySchema, request.body);
    return { peer: nodes.addOutboundPeer(body, actorOf(request)) };
  });

  app.get<{ Params: { peerId: string } }>("/api/v1/nodes/peers/:peerId", async (request) => {
    const peer = nodes.getPeer(request.params.peerId);
    return { peer, online: wsHub?.isPeerOnline(peer.id) ?? peer.connection_state === "connected" };
  });

  app.patch<{ Params: { peerId: string } }>("/api/v1/nodes/peers/:peerId", async (request) => {
    const body = parseBody(patchNodePeerBodySchema, request.body);
    return { peer: nodes.updatePeer(request.params.peerId, body) };
  });

  app.post<{ Params: { peerId: string } }>("/api/v1/nodes/peers/:peerId/revoke", async (request) => {
    const body = parseBody(revokeNodePeerBodySchema, request.body);
    const peer = nodes.revokePeer(request.params.peerId, body.reason ?? "用户撤销设备信任", actorOf(request));
    return { peer };
  });

  app.post<{ Params: { peerId: string } }>("/api/v1/nodes/peers/:peerId/reconnect-state", async (request) => {
    const body = parseBody(updateReconnectStateBodySchema, request.body);
    return nodes.updateReconnectState(request.params.peerId, body);
  });

  app.post<{ Params: { peerId: string } }>("/api/v1/nodes/peers/:peerId/rpc", async (request) => {
    if (!wsHub) {
      throw new HttpError(ERROR_CODES.NODE_OFFLINE, loc("节点传输层未启动", "Node WebSocket hub is unavailable"));
    }
    const body = parseBody(nodeHttpRpcCallSchema, request.body);
    try {
      const result = await wsHub.callPeer(request.params.peerId, body.method, body.params);
      return { v: NODE_PROTOCOL_VERSION, ok: true, result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isOffline = message.includes(ERROR_CODES.NODE_OFFLINE);
      throw new HttpError(
        isOffline ? ERROR_CODES.NODE_OFFLINE : ERROR_CODES.NODE_RPC_FAILED,
        loc(message, message),
      );
    }
  });

  app.get("/api/v1/nodes/pair/invites", async () => ({ invites: nodes.listPairInvites() }));

  app.post("/api/v1/nodes/pair/invites", async (request) => {
    const body = parseBody(createPairInviteBodySchema, request.body);
    return nodes.createPairInvite(body);
  });

  app.delete<{ Params: { inviteId: string } }>("/api/v1/nodes/pair/invites/:inviteId", async (request) => ({
    invite: nodes.revokePairInvite(request.params.inviteId),
  }));

  app.get("/api/v1/nodes/pair/requests", async (request) => {
    const query = request.query as Record<string, string | undefined>;
    return { requests: nodes.listPairRequests(query["status"]) };
  });

  app.post<{ Params: { requestId: string } }>(
    "/api/v1/nodes/pair/requests/:requestId/approve",
    async (request) => {
      const body = parseBody(approvePairRequestBodySchema, request.body);
      return nodes.approvePairRequest(request.params.requestId, body, actorOf(request));
    },
  );

  app.post<{ Params: { requestId: string } }>(
    "/api/v1/nodes/pair/requests/:requestId/reject",
    async (request) => {
      const body = parseBody(rejectPairRequestBodySchema, request.body);
      return { request: nodes.rejectPairRequest(request.params.requestId, body.reason, actorOf(request)) };
    },
  );

  app.get("/api/v1/nodes/events", async (request) => {
    const query = request.query as Record<string, string | undefined>;
    const afterSeq = Number(query["after_seq"] ?? "0");
    const limit = Number(query["limit"] ?? "200");
    if (!Number.isInteger(afterSeq) || afterSeq < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("after_seq / limit 参数非法", "Invalid after_seq / limit"));
    }
    return { events: nodes.replayEvents(afterSeq, limit), head_seq: nodes.headEventSeq() };
  });

  /* --------------------------------------------------- 远端设备协议入口 */

  app.post("/api/v1/node-rpc/pair/request", async (request) => {
    const body = parseBody(submitPairRequestBodySchema, request.body);
    return nodes.submitPairRequest(body);
  });

  app.get<{ Params: { requestId: string } }>("/api/v1/node-rpc/pair/status/:requestId", async (request) => {
    const rawHeader = request.headers[NODE_PAIR_POLL_TOKEN_HEADER];
    const pollToken = typeof rawHeader === "string" ? rawHeader : undefined;
    return nodes.getPairRequestStatus(request.params.requestId, pollToken);
  });

  app.post("/api/v1/node-rpc/hello", async (request) => {
    const actor = actorOf(request);
    if (actor.kind !== "remote-device") {
      throw new HttpError(ERROR_CODES.AUTH_FORBIDDEN, loc("仅限已配对远端设备", "Remote device credential required"));
    }
    nodes.recordPeerSeen(actor.id);
    return {
      v: NODE_PROTOCOL_VERSION,
      server_node: nodes.localNode(),
      peer_id: actor.id,
      head_seq: nodes.headEventSeq(),
    };
  });

  app.post("/api/v1/node-rpc/call", async (request) => {
    const actor = actorOf(request);
    if (actor.kind !== "remote-device") {
      throw new HttpError(ERROR_CODES.AUTH_FORBIDDEN, loc("仅限已配对远端设备", "Remote device credential required"));
    }
    const body = parseBody(nodeHttpRpcCallSchema, request.body);
    return nodes.handleRpcRequest(actor, {
      v: body.v,
      kind: "rpc.request",
      id: body.id ?? `http_${Date.now()}`,
      method: body.method,
      params: body.params,
      ...(body.correlation_id ? { correlation_id: body.correlation_id } : {}),
      ts: new Date().toISOString(),
    });
  });

  app.get("/api/v1/node-rpc/events", async (request) => {
    const actor = actorOf(request);
    if (actor.kind !== "remote-device") {
      throw new HttpError(ERROR_CODES.AUTH_FORBIDDEN, loc("仅限已配对远端设备", "Remote device credential required"));
    }
    const query = request.query as Record<string, string | undefined>;
    const afterSeq = Number(query["after_seq"] ?? "0");
    const limit = Number(query["limit"] ?? "200");
    if (!Number.isInteger(afterSeq) || afterSeq < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("after_seq / limit 参数非法", "Invalid after_seq / limit"));
    }
    return {
      v: NODE_PROTOCOL_VERSION,
      events: nodes.replayEvents(afterSeq, limit, actor.nodeId),
      head_seq: nodes.headEventSeq(),
    };
  });
}
