/**
 * 阶段 1：多端节点通信服务（节点身份、配对邀请与审批、手动添加、信任撤销、版本化 RPC/事件日志与重连状态）。
 *
 * 硬规则：
 * - 二维码配对码与 poll_token、设备令牌（nxd_）在 SQLite 中只存 sha256 哈希，不落明文。
 * - 首次批准签发的 nxd_ 令牌仅在内存一次性暂存 5 分钟，由请求端凭 poll_token 领取一次后立即销毁。
 * - 撤销信任同时吊销凭据、断开在线 /node/ws 连接、触发手机操控会话强制停止回调；
 *   撤销后必须凭新邀请重新走完整批准流程。
 * - 长期设备配对信任与单次任务手机操控授权彻底解耦。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { hostname } from "node:os";
import {
  API_VERSION,
  DEFAULT_PAIRED_DEVICE_SCOPES,
  DEFAULT_RECONNECT_POLICY,
  ERROR_CODES,
  NODE_PROTOCOL_VERSION,
  NODE_SUPPORTED_PROTOCOL_VERSIONS,
  buildNodeConnectUri,
  computeReconnectDelayMs,
  formatNodeEndpoint,
  loc,
  negotiateNodeProtocolVersion,
  nodeCapabilitiesSchema,
  nodeRpcRequestSchema,
  type AddManualNodeBody,
  type ApprovePairRequestBody,
  type CreatePairInviteBody,
  type LocalNodeInfo,
  type NodeCapabilities,
  type NodeConnectionState,
  type NodeEventType,
  type NodePairInvite,
  type NodePairRequest,
  type NodePeer,
  type NodeQrPayload,
  type NodeRole,
  type NodeRpcErrorResponse,
  type NodeRpcMethod,
  type NodeRpcRequest,
  type NodeRpcResponse,
  type NodeProtocolEvent,
  type PatchLocalNodeBody,
  type PatchNodePeerBody,
  type SubmitPairRequestBody,
  type UpdateReconnectStateBody,
} from "@nexuscore/contracts";
import { SERVER_VERSION } from "../config.js";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { actorLabel, type Actor, type IdentityService } from "../identity.js";
import type { SecurityAudit } from "../security/audit.js";
import { NodeWorkspaceRpc } from "./workspace-rpc.js";

const LOCAL_NODE_KV_KEY = "node.local_identity";
const TOKEN_HANDOFF_TTL_MS = 5 * 60 * 1000;
const PAIR_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function normalizePairCode(code: string): string {
  return code.trim().toUpperCase();
}

function generatePairCode(): string {
  const bytes = randomBytes(12);
  let raw = "";
  for (const byte of bytes) {
    raw += PAIR_CODE_ALPHABET[byte % PAIR_CODE_ALPHABET.length];
  }
  return `NXC-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || raw === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== "string" || raw === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

function parseCapabilities(raw: unknown): NodeCapabilities {
  const res = nodeCapabilitiesSchema.safeParse(parseJsonObject(raw));
  return res.success
    ? res.data
    : nodeCapabilitiesSchema.parse({ rpc_v1: true, events_replay: true });
}

function toPeerView(row: Record<string, unknown>): NodePeer {
  const address = (row["address"] as string | null) ?? null;
  const port = row["port"] === null || row["port"] === undefined ? null : Number(row["port"]);
  const tls = Number(row["tls"] ?? 0) === 1;
  return {
    id: String(row["id"]),
    node_id: String(row["node_id"]),
    display_name: String(row["display_name"]),
    role: String(row["role"]) as NodeRole,
    direction: String(row["direction"]) as NodePeer["direction"],
    address,
    port,
    tls,
    endpoint: address !== null && port !== null ? formatNodeEndpoint(address, port, tls) : null,
    trust_status: String(row["trust_status"]) as NodePeer["trust_status"],
    credential_id: (row["credential_id"] as string | null) ?? null,
    credential_fingerprint: (row["credential_fingerprint"] as string | null) ?? null,
    scopes: parseStringArray(row["scopes_json"]),
    capabilities: parseCapabilities(row["capabilities_json"]),
    connection_state: String(row["connection_state"]) as NodeConnectionState,
    reconnect_attempt: Number(row["reconnect_attempt"] ?? 0),
    last_error: (row["last_error"] as string | null) ?? null,
    protocol_version: Number(row["protocol_version"] ?? NODE_PROTOCOL_VERSION),
    device_model: (row["device_model"] as string | null) ?? null,
    os_version: (row["os_version"] as string | null) ?? null,
    app_version: (row["app_version"] as string | null) ?? null,
    paired_at: (row["paired_at"] as string | null) ?? null,
    connected_at: (row["connected_at"] as string | null) ?? null,
    last_seen_at: (row["last_seen_at"] as string | null) ?? null,
    revoked_at: (row["revoked_at"] as string | null) ?? null,
    revoked_reason: (row["revoked_reason"] as string | null) ?? null,
    created_at: String(row["created_at"]),
    updated_at: String(row["updated_at"]),
  };
}

function toInviteView(row: Record<string, unknown>): NodePairInvite {
  return {
    id: String(row["id"]),
    node_id: String(row["node_id"]),
    display_name_hint: (row["display_name_hint"] as string | null) ?? null,
    address: String(row["address"]),
    port: Number(row["port"]),
    tls: Number(row["tls"] ?? 0) === 1,
    code_hint: String(row["code_hint"]),
    max_uses: Number(row["max_uses"]),
    uses_count: Number(row["uses_count"]),
    expires_at: String(row["expires_at"]),
    revoked_at: (row["revoked_at"] as string | null) ?? null,
    created_at: String(row["created_at"]),
  };
}

function toPairRequestView(row: Record<string, unknown>): NodePairRequest {
  return {
    id: String(row["id"]),
    invite_id: String(row["invite_id"]),
    peer_node_id: String(row["peer_node_id"]),
    display_name: String(row["display_name"]),
    role: String(row["role"]) as NodeRole,
    address: (row["address"] as string | null) ?? null,
    port: row["port"] === null || row["port"] === undefined ? null : Number(row["port"]),
    tls: Number(row["tls"] ?? 0) === 1,
    device_model: (row["device_model"] as string | null) ?? null,
    os_version: (row["os_version"] as string | null) ?? null,
    app_version: (row["app_version"] as string | null) ?? null,
    capabilities: parseCapabilities(row["capabilities_json"]),
    protocol_version: Number(row["protocol_version"] ?? NODE_PROTOCOL_VERSION),
    status: String(row["status"]) as NodePairRequest["status"],
    issued_peer_id: (row["issued_peer_id"] as string | null) ?? null,
    decision_reason: (row["decision_reason"] as string | null) ?? null,
    decided_by: (row["decided_by"] as string | null) ?? null,
    decided_at: (row["decided_at"] as string | null) ?? null,
    credential_delivered_at: (row["credential_delivered_at"] as string | null) ?? null,
    expires_at: String(row["expires_at"]),
    created_at: String(row["created_at"]),
    updated_at: String(row["updated_at"]),
  };
}

function toEventView(row: Record<string, unknown>): NodeProtocolEvent {
  return {
    v: NODE_PROTOCOL_VERSION,
    kind: "event",
    seq: Number(row["seq"]),
    event_id: String(row["event_id"]),
    type: String(row["type"]) as NodeEventType,
    ts: String(row["ts"]),
    source_node_id: String(row["source_node_id"]),
    target_node_id: (row["target_node_id"] as string | null) ?? null,
    data: parseJsonObject(row["data_json"]),
  };
}

interface StoredLocalIdentity {
  node_id: string;
  display_name: string;
  role: NodeRole;
  created_at: string;
}

export type PhoneControlRpcHandler = (
  actor: Extract<Actor, { kind: "remote-device" }>,
  method: NodeRpcMethod,
  params: Record<string, unknown>,
) => Promise<unknown>;

export interface NodeServiceDeps {
  store: Store;
  identity: IdentityService;
  audit?: SecurityAudit;
  defaultHost?: () => string;
  defaultPort?: () => number;
  now?: () => string;
  role?: NodeRole;
  workspaceRoot?: string;
}

export class NodeService {
  private readonly store: Store;
  private readonly identity: IdentityService;
  private readonly audit: SecurityAudit | undefined;
  private readonly now: () => string;
  private readonly defaultHost: () => string;
  private readonly defaultPort: () => number;
  private readonly defaultRole: NodeRole;
  private readonly workspace: NodeWorkspaceRpc | null;

  /** 一次性设备令牌内存暂存（永不落 SQLite；领取一次或 TTL 到期立即销毁）。 */
  private readonly pendingTokenHandoffs = new Map<string, { token: string; fingerprint: string; expiresAtMs: number }>();
  private readonly eventListeners = new Set<(event: NodeProtocolEvent) => void>();
  private readonly revokedListeners = new Set<(peer: NodePeer, reason: string) => void>();
  private phoneControlRpcHandler: PhoneControlRpcHandler | null = null;
  private cachedIdentity: StoredLocalIdentity | null = null;

  constructor(deps: NodeServiceDeps) {
    this.store = deps.store;
    this.identity = deps.identity;
    this.audit = deps.audit;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.defaultHost = deps.defaultHost ?? (() => "127.0.0.1");
    this.defaultPort = deps.defaultPort ?? (() => 43110);
    this.defaultRole = deps.role ?? "desktop";
    this.workspace = deps.workspaceRoot ? new NodeWorkspaceRpc(deps.workspaceRoot, this.now) : null;
  }

  attachPhoneControlRpc(handler: PhoneControlRpcHandler): void {
    this.phoneControlRpcHandler = handler;
  }

  subscribeEvents(listener: (event: NodeProtocolEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onPeerRevoked(listener: (peer: NodePeer, reason: string) => void): () => void {
    this.revokedListeners.add(listener);
    return () => this.revokedListeners.delete(listener);
  }

  private nowMs(): number {
    const parsed = Date.parse(this.now());
    return Number.isFinite(parsed) ? parsed : Date.now();
  }

  private ensureIdentity(): StoredLocalIdentity {
    if (this.cachedIdentity !== null) return this.cachedIdentity;
    const raw = this.store.getKv(LOCAL_NODE_KV_KEY);
    if (raw !== undefined) {
      try {
        const parsed = JSON.parse(raw) as Partial<StoredLocalIdentity>;
        if (typeof parsed.node_id === "string" && parsed.node_id.length > 0) {
          this.cachedIdentity = {
            node_id: parsed.node_id,
            display_name: typeof parsed.display_name === "string" && parsed.display_name.trim() !== ""
              ? parsed.display_name.trim()
              : hostname() || "NexusCore Node",
            role: parsed.role === "server" || parsed.role === "mobile" || parsed.role === "desktop"
              ? parsed.role
              : this.defaultRole,
            created_at: typeof parsed.created_at === "string" ? parsed.created_at : this.now(),
          };
          return this.cachedIdentity;
        }
      } catch {
        // 记录损坏时重新生成本机身份（不影响既有远端信任库校验）。
      }
    }
    const created: StoredLocalIdentity = {
      node_id: `node_${randomUUID()}`,
      display_name: hostname() || "NexusCore Node",
      role: this.defaultRole,
      created_at: this.now(),
    };
    this.store.setKv(LOCAL_NODE_KV_KEY, JSON.stringify(created), created.created_at);
    this.cachedIdentity = created;
    return created;
  }

  localNode(): LocalNodeInfo {
    const id = this.ensureIdentity();
    const port = this.defaultPort();
    const host = this.defaultHost();
    return {
      node_id: id.node_id,
      display_name: id.display_name,
      role: id.role,
      protocol_version: NODE_PROTOCOL_VERSION,
      supported_protocol_versions: [...NODE_SUPPORTED_PROTOCOL_VERSIONS],
      api_version: API_VERSION,
      server_version: SERVER_VERSION,
      capabilities: {
        rpc_v1: true,
        events_replay: true,
        remote_sessions: true,
        phone_control_bridge: false,
        system_bridge_shizuku: false,
        system_bridge_adb: false,
        proot_runtime: false,
        file_transfer: this.workspace !== null,
      },
      listen_addresses: port > 0 ? [formatNodeEndpoint(host, port, false)] : [],
      created_at: id.created_at,
    };
  }

  updateLocalNode(patch: PatchLocalNodeBody): LocalNodeInfo {
    const current = this.ensureIdentity();
    const next: StoredLocalIdentity = {
      ...current,
      ...(patch.display_name !== undefined ? { display_name: patch.display_name } : {}),
      ...(patch.role !== undefined ? { role: patch.role } : {}),
    };
    this.store.setKv(LOCAL_NODE_KV_KEY, JSON.stringify(next), this.now());
    this.cachedIdentity = next;
    return this.localNode();
  }

  appendEvent(
    type: NodeEventType,
    data: Record<string, unknown>,
    targetNodeId: string | null = null,
  ): NodeProtocolEvent {
    const eventId = `nevt_${randomUUID()}`;
    const ts = this.now();
    const sourceNodeId = this.ensureIdentity().node_id;
    const result = this.store.db
      .prepare(
        `INSERT INTO node_events (event_id, type, source_node_id, target_node_id, ts, data_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(eventId, type, sourceNodeId, targetNodeId, ts, JSON.stringify(data));
    const event: NodeProtocolEvent = {
      v: NODE_PROTOCOL_VERSION,
      kind: "event",
      seq: Number(result.lastInsertRowid),
      event_id: eventId,
      type,
      ts,
      source_node_id: sourceNodeId,
      target_node_id: targetNodeId,
      data,
    };
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // 单订阅者异常不影响其他监听器与事件落库。
      }
    }
    return event;
  }

  headEventSeq(): number {
    const row = this.store.db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM node_events").get() as { s: number };
    return Number(row.s);
  }

  /**
   * 回放节点事件。
   * 传 targetNodeId 时严格只返回属于该远端设备的事件，绝不泄露其他设备的配对/操控记录。
   */
  replayEvents(afterSeq: number, limit = 200, targetNodeId?: string): NodeProtocolEvent[] {
    const clamped = Math.min(Math.max(limit, 1), 1000);
    const rows = (
      targetNodeId !== undefined
        ? this.store.db
            .prepare(
              `SELECT * FROM node_events WHERE seq > ? AND target_node_id = ? ORDER BY seq ASC LIMIT ?`,
            )
            .all(afterSeq, targetNodeId, clamped)
        : this.store.db
            .prepare(`SELECT * FROM node_events WHERE seq > ? ORDER BY seq ASC LIMIT ?`)
            .all(afterSeq, clamped)
    ) as unknown as Record<string, unknown>[];
    return rows.map(toEventView);
  }

  /* --------------------------------------------------- 配对邀请（QR/短码） */

  createPairInvite(input: CreatePairInviteBody): {
    invite: NodePairInvite;
    pair_code: string;
    qr_payload: NodeQrPayload;
    qr_uri: string;
  } {
    const local = this.ensureIdentity();
    const address = input.address ?? this.defaultHost();
    const port = input.port ?? this.defaultPort();
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new HttpError(
        ERROR_CODES.NODE_INVALID_ADDRESS,
        loc("节点端口无效", "Invalid node port"),
        loc("请显式传入 1..65535 的端口", "Provide a valid port in 1..65535"),
      );
    }
    const ts = this.now();
    const expiresAt = new Date(this.nowMs() + input.ttl_seconds * 1000).toISOString();
    const pairCode = generatePairCode();
    const normalized = normalizePairCode(pairCode);
    const inviteId = `inv_${randomUUID()}`;
    const codeHint = normalized.slice(-4);
    this.store.db
      .prepare(
        `INSERT INTO node_pair_invites
         (id, node_id, code_hash, code_hint, display_name_hint, address, port, tls, max_uses, uses_count, expires_at, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?)`,
      )
      .run(
        inviteId,
        local.node_id,
        sha256Hex(normalized),
        codeHint,
        input.display_name_hint ?? local.display_name,
        address,
        port,
        input.tls ? 1 : 0,
        input.max_uses,
        expiresAt,
        ts,
      );
    const row = this.store.db
      .prepare("SELECT * FROM node_pair_invites WHERE id = ?")
      .get(inviteId) as unknown as Record<string, unknown>;
    const invite = toInviteView(row);
    const qrPayload: NodeQrPayload = {
      v: NODE_PROTOCOL_VERSION,
      node_id: local.node_id,
      display_name: input.display_name_hint ?? local.display_name,
      role: local.role,
      address,
      port,
      tls: input.tls,
      pair_code: pairCode,
      expires_at: expiresAt,
    };
    this.audit?.record({
      actor: "owner",
      action: "node.pair_invite.created",
      objectKind: "node_pair_invite",
      objectId: inviteId,
      result: "executed",
      authorization: "owner",
      detail: { address, port, tls: input.tls, max_uses: input.max_uses, expires_at: expiresAt, code_hint: codeHint },
    });
    return {
      invite,
      pair_code: pairCode,
      qr_payload: qrPayload,
      qr_uri: buildNodeConnectUri(qrPayload),
    };
  }

  listPairInvites(): NodePairInvite[] {
    const rows = this.store.db
      .prepare("SELECT * FROM node_pair_invites ORDER BY created_at DESC LIMIT 100")
      .all() as unknown as Record<string, unknown>[];
    return rows.map(toInviteView);
  }

  revokePairInvite(inviteId: string): NodePairInvite {
    const row = this.store.db
      .prepare("SELECT * FROM node_pair_invites WHERE id = ?")
      .get(inviteId) as unknown as Record<string, unknown> | undefined;
    if (row === undefined) {
      throw new HttpError(
        ERROR_CODES.NODE_PAIR_NOT_FOUND,
        loc("配对邀请不存在", "Pair invite not found"),
      );
    }
    const ts = this.now();
    this.store.db
      .prepare("UPDATE node_pair_invites SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?")
      .run(ts, inviteId);
    const updated = this.store.db
      .prepare("SELECT * FROM node_pair_invites WHERE id = ?")
      .get(inviteId) as unknown as Record<string, unknown>;
    return toInviteView(updated);
  }

  /* --------------------------------------------------- 配对申请与批准 */

  submitPairRequest(body: SubmitPairRequestBody): {
    request: NodePairRequest;
    poll_token: string;
    negotiated_protocol_version: number;
    server_node: LocalNodeInfo;
  } {
    const negotiated = negotiateNodeProtocolVersion(body.supported_protocol_versions);
    if (negotiated === null) {
      throw new HttpError(
        ERROR_CODES.NODE_PROTOCOL_INCOMPATIBLE,
        loc("节点协议版本不兼容", "Incompatible node protocol version"),
        loc("请升级客户端或桌面端至支持协议 v1", "Update client or desktop to support protocol v1"),
        { remote_versions: body.supported_protocol_versions, local_versions: NODE_SUPPORTED_PROTOCOL_VERSIONS },
      );
    }
    const normalizedCode = normalizePairCode(body.pair_code);
    const codeHash = sha256Hex(normalizedCode);
    const ts = this.now();
    const nowMs = this.nowMs();
    const pollToken = randomBytes(32).toString("hex");
    const requestId = `preq_${randomUUID()}`;

    const requestRow = this.store.transaction(() => {
      const invite = this.store.db
        .prepare("SELECT * FROM node_pair_invites WHERE code_hash = ?")
        .get(codeHash) as unknown as Record<string, unknown> | undefined;
      if (invite === undefined) {
        throw new HttpError(
          ERROR_CODES.NODE_PAIR_INVALID_CODE,
          loc("配对码无效", "Invalid pairing code"),
          loc("请重新扫码或核对桌面端生成的配对码", "Scan the QR code again or double-check the pairing code"),
        );
      }
      if (invite["revoked_at"] !== null) {
        throw new HttpError(
          ERROR_CODES.NODE_PAIR_EXPIRED,
          loc("配对邀请已作废", "Pair invite has been revoked"),
        );
      }
      if (Date.parse(String(invite["expires_at"])) <= nowMs) {
        throw new HttpError(
          ERROR_CODES.NODE_PAIR_EXPIRED,
          loc("配对邀请已过期", "Pair invite has expired"),
          loc("请在桌面端重新生成二维码或配对码", "Generate a fresh QR code or pairing code on the desktop"),
        );
      }
      const uses = Number(invite["uses_count"]);
      const maxUses = Number(invite["max_uses"]);
      if (uses >= maxUses) {
        throw new HttpError(
          ERROR_CODES.NODE_PAIR_EXPIRED,
          loc("配对邀请次数已用尽", "Pair invite has already been used"),
          loc("请在桌面端生成新的配对码", "Generate a new pairing code on the desktop"),
        );
      }
      this.store.db
        .prepare("UPDATE node_pair_invites SET uses_count = uses_count + 1 WHERE id = ?")
        .run(String(invite["id"]));

      const expiresAt = String(invite["expires_at"]);
      const caps = body.capabilities ?? nodeCapabilitiesSchema.parse({ rpc_v1: true, events_replay: true });
      this.store.db
        .prepare(
          `INSERT INTO node_pair_requests
           (id, invite_id, poll_token_hash, peer_node_id, display_name, role, address, port, tls,
            device_model, os_version, app_version, capabilities_json, protocol_version, status,
            issued_peer_id, decision_reason, decided_by, decided_at, credential_delivered_at,
            expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          requestId,
          String(invite["id"]),
          sha256Hex(pollToken),
          body.node_id,
          body.display_name,
          body.role,
          body.address ?? null,
          body.port ?? null,
          body.tls ? 1 : 0,
          body.device_model ?? null,
          body.os_version ?? null,
          body.app_version ?? null,
          JSON.stringify(caps),
          negotiated,
          expiresAt,
          ts,
          ts,
        );
      return this.store.db
        .prepare("SELECT * FROM node_pair_requests WHERE id = ?")
        .get(requestId) as unknown as Record<string, unknown>;
    });

    const view = toPairRequestView(requestRow);
    this.audit?.record({
      actor: `pair-request:${requestId}`,
      action: "node.pair.requested",
      objectKind: "node_pair_request",
      objectId: requestId,
      result: "info",
      authorization: "pair_invite_code",
      detail: { peer_node_id: view.peer_node_id, display_name: view.display_name, role: view.role },
    });
    // 配对申请仅发给本机主人面（target_node_id 为 null），绝不广播给其他远端设备。
    this.appendEvent("node.pair.requested", { request: view }, null);
    return {
      request: view,
      poll_token: pollToken,
      negotiated_protocol_version: negotiated,
      server_node: this.localNode(),
    };
  }

  private pruneExpiredHandoffs(): void {
    const nowMs = this.nowMs();
    for (const [key, entry] of this.pendingTokenHandoffs) {
      if (entry.expiresAtMs <= nowMs) this.pendingTokenHandoffs.delete(key);
    }
  }

  /**
   * 设备端凭一次性 poll_token 轮询审批结果。
   * 审批通过后第一次调用会一次性发放 nxd_ 设备凭据，随后立即从内存销毁。
   */
  getPairRequestStatus(requestId: string, pollToken: string | undefined): {
    status: NodePairRequest["status"];
    request: NodePairRequest;
    server_node: LocalNodeInfo;
    peer_id: string | null;
    device_token: string | null;
    credential_fingerprint: string | null;
  } {
    this.pruneExpiredHandoffs();
    const row = this.store.db
      .prepare("SELECT * FROM node_pair_requests WHERE id = ?")
      .get(requestId) as unknown as Record<string, unknown> | undefined;
    if (row === undefined) {
      throw new HttpError(
        ERROR_CODES.NODE_PAIR_NOT_FOUND,
        loc("配对申请不存在", "Pair request not found"),
      );
    }
    if (pollToken === undefined || pollToken.trim() === "") {
      throw new HttpError(
        ERROR_CODES.AUTH_UNAUTHORIZED,
        loc("缺少配对轮询令牌", "Missing pair poll token"),
        loc("在请求头携带 x-nexuscore-pair-poll-token", "Include x-nexuscore-pair-poll-token header"),
      );
    }
    if (!safeEqualHex(sha256Hex(pollToken.trim()), String(row["poll_token_hash"]))) {
      throw new HttpError(
        ERROR_CODES.AUTH_UNAUTHORIZED,
        loc("配对轮询令牌无效", "Invalid pair poll token"),
      );
    }
    let currentRow = row;
    if (row["status"] === "pending" && Date.parse(String(row["expires_at"])) <= this.nowMs()) {
      const ts = this.now();
      this.store.db
        .prepare("UPDATE node_pair_requests SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'")
        .run(ts, requestId);
      currentRow = this.store.db
        .prepare("SELECT * FROM node_pair_requests WHERE id = ?")
        .get(requestId) as unknown as Record<string, unknown>;
    }
    let deviceToken: string | null = null;
    let fingerprint: string | null = null;
    if (currentRow["status"] === "approved") {
      const handoff = this.pendingTokenHandoffs.get(requestId);
      if (handoff !== undefined && handoff.expiresAtMs > this.nowMs()) {
        this.pendingTokenHandoffs.delete(requestId);
        deviceToken = handoff.token;
        fingerprint = handoff.fingerprint;
        const ts = this.now();
        this.store.db
          .prepare("UPDATE node_pair_requests SET credential_delivered_at = ?, updated_at = ? WHERE id = ?")
          .run(ts, ts, requestId);
        currentRow = this.store.db
          .prepare("SELECT * FROM node_pair_requests WHERE id = ?")
          .get(requestId) as unknown as Record<string, unknown>;
      }
    }
    const view = toPairRequestView(currentRow);
    return {
      status: view.status,
      request: view,
      server_node: this.localNode(),
      peer_id: view.issued_peer_id,
      device_token: deviceToken,
      credential_fingerprint: fingerprint,
    };
  }

  listPairRequests(status?: string): NodePairRequest[] {
    const rows = (
      status
        ? this.store.db
            .prepare("SELECT * FROM node_pair_requests WHERE status = ? ORDER BY created_at DESC LIMIT 200")
            .all(status)
        : this.store.db
            .prepare("SELECT * FROM node_pair_requests ORDER BY created_at DESC LIMIT 200")
            .all()
    ) as unknown as Record<string, unknown>[];
    return rows.map(toPairRequestView);
  }

  approvePairRequest(
    requestId: string,
    body: ApprovePairRequestBody = {},
    actor: Actor = { kind: "owner", id: "owner" },
  ): { request: NodePairRequest; peer: NodePeer } {
    this.pruneExpiredHandoffs();
    const ts = this.now();
    const scopes = body.scopes ? [...new Set(body.scopes)] : [...DEFAULT_PAIRED_DEVICE_SCOPES];

    const outcome = this.store.transaction(() => {
      const row = this.store.db
        .prepare("SELECT * FROM node_pair_requests WHERE id = ?")
        .get(requestId) as unknown as Record<string, unknown> | undefined;
      if (row === undefined) {
        throw new HttpError(
          ERROR_CODES.NODE_PAIR_NOT_FOUND,
          loc("配对申请不存在", "Pair request not found"),
        );
      }
      if (row["status"] !== "pending") {
        throw new HttpError(
          ERROR_CODES.NODE_PAIR_INVALID_STATE,
          loc(`配对申请当前状态为 ${String(row["status"])}，无法再次批准`, `Pair request is ${String(row["status"])} and cannot be approved`),
        );
      }
      if (Date.parse(String(row["expires_at"])) <= this.nowMs()) {
        this.store.db
          .prepare("UPDATE node_pair_requests SET status = 'expired', updated_at = ? WHERE id = ?")
          .run(ts, requestId);
        throw new HttpError(
          ERROR_CODES.NODE_PAIR_EXPIRED,
          loc("配对申请已过期，请让手机重新扫码或输入新配对码", "Pair request has expired; ask the device to pair again"),
        );
      }

      const peerNodeId = String(row["peer_node_id"]);
      const displayName = body.display_name_override ?? String(row["display_name"]);
      const existing = this.store.db
        .prepare("SELECT * FROM node_peers WHERE node_id = ?")
        .get(peerNodeId) as unknown as Record<string, unknown> | undefined;
      const peerId = existing ? String(existing["id"]) : `peer_${randomUUID()}`;
      const issued = this.identity.issueRemoteDeviceCredential(peerId, scopes);

      if (existing) {
        this.store.db
          .prepare(
            `UPDATE node_peers
                SET display_name = ?, role = ?,
                    direction = CASE WHEN direction = 'outbound' THEN 'mutual' ELSE direction END,
                    address = COALESCE(?, address), port = COALESCE(?, port),
                    tls = ?, trust_status = 'approved',
                    credential_id = ?, credential_fingerprint = ?,
                    scopes_json = ?, capabilities_json = ?,
                    connection_state = 'disconnected', reconnect_attempt = 0, last_error = NULL,
                    protocol_version = ?, device_model = COALESCE(?, device_model),
                    os_version = COALESCE(?, os_version), app_version = COALESCE(?, app_version),
                    paired_at = ?, revoked_at = NULL, revoked_reason = NULL, updated_at = ?
              WHERE id = ?`,
          )
          .run(
            displayName,
            String(row["role"]),
            (row["address"] as string | null) ?? null,
            row["port"] === null || row["port"] === undefined ? null : Number(row["port"]),
            Number(row["tls"] ?? 0),
            issued.credentialId,
            issued.fingerprint,
            JSON.stringify(issued.scopes),
            String(row["capabilities_json"]),
            Number(row["protocol_version"] ?? NODE_PROTOCOL_VERSION),
            (row["device_model"] as string | null) ?? null,
            (row["os_version"] as string | null) ?? null,
            (row["app_version"] as string | null) ?? null,
            ts,
            ts,
            peerId,
          );
      } else {
        this.store.db
          .prepare(
            `INSERT INTO node_peers
             (id, node_id, display_name, role, direction, address, port, tls, trust_status,
              credential_id, credential_fingerprint, scopes_json, capabilities_json,
              connection_state, reconnect_attempt, last_error, protocol_version,
              device_model, os_version, app_version, paired_at, connected_at, last_seen_at,
              revoked_at, revoked_reason, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'inbound', ?, ?, ?, 'approved', ?, ?, ?, ?, 'disconnected', 0, NULL, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
          )
          .run(
            peerId,
            peerNodeId,
            displayName,
            String(row["role"]),
            (row["address"] as string | null) ?? null,
            row["port"] === null || row["port"] === undefined ? null : Number(row["port"]),
            Number(row["tls"] ?? 0),
            issued.credentialId,
            issued.fingerprint,
            JSON.stringify(issued.scopes),
            String(row["capabilities_json"]),
            Number(row["protocol_version"] ?? NODE_PROTOCOL_VERSION),
            (row["device_model"] as string | null) ?? null,
            (row["os_version"] as string | null) ?? null,
            (row["app_version"] as string | null) ?? null,
            ts,
            ts,
            ts,
          );
      }

      this.store.db
        .prepare(
          `UPDATE node_pair_requests
              SET status = 'approved', issued_peer_id = ?, decision_reason = ?, decided_by = ?, decided_at = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(peerId, body.note ?? null, actorLabel(actor), ts, ts, requestId);

      const updatedReq = this.store.db
        .prepare("SELECT * FROM node_pair_requests WHERE id = ?")
        .get(requestId) as unknown as Record<string, unknown>;
      const updatedPeer = this.store.db
        .prepare("SELECT * FROM node_peers WHERE id = ?")
        .get(peerId) as unknown as Record<string, unknown>;
      return {
        request: toPairRequestView(updatedReq),
        peer: toPeerView(updatedPeer),
        token: issued.token,
        fingerprint: issued.fingerprint,
      };
    });

    this.pendingTokenHandoffs.set(requestId, {
      token: outcome.token,
      fingerprint: outcome.fingerprint,
      expiresAtMs: this.nowMs() + TOKEN_HANDOFF_TTL_MS,
    });
    this.audit?.record({
      actor: actorLabel(actor),
      action: "node.pair.approved",
      objectKind: "node_peer",
      objectId: outcome.peer.id,
      result: "approved",
      authorization: "owner_explicit_pairing_approval",
      detail: {
        request_id: requestId,
        peer_node_id: outcome.peer.node_id,
        scopes: outcome.peer.scopes,
        credential_fingerprint: outcome.fingerprint,
      },
    });
    this.appendEvent(
      "node.pair.approved",
      { request_id: requestId, peer: outcome.peer },
      outcome.peer.node_id,
    );
    return { request: outcome.request, peer: outcome.peer };
  }

  rejectPairRequest(
    requestId: string,
    reason?: string,
    actor: Actor = { kind: "owner", id: "owner" },
  ): NodePairRequest {
    const ts = this.now();
    const row = this.store.db
      .prepare("SELECT * FROM node_pair_requests WHERE id = ?")
      .get(requestId) as unknown as Record<string, unknown> | undefined;
    if (row === undefined) {
      throw new HttpError(
        ERROR_CODES.NODE_PAIR_NOT_FOUND,
        loc("配对申请不存在", "Pair request not found"),
      );
    }
    if (row["status"] !== "pending") {
      throw new HttpError(
        ERROR_CODES.NODE_PAIR_INVALID_STATE,
        loc(`配对申请当前状态为 ${String(row["status"])}，无法拒绝`, `Pair request is ${String(row["status"])}`),
      );
    }
    this.store.db
      .prepare(
        `UPDATE node_pair_requests
            SET status = 'rejected', decision_reason = ?, decided_by = ?, decided_at = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(reason ?? null, actorLabel(actor), ts, ts, requestId);
    const updated = this.store.db
      .prepare("SELECT * FROM node_pair_requests WHERE id = ?")
      .get(requestId) as unknown as Record<string, unknown>;
    const view = toPairRequestView(updated);
    this.audit?.record({
      actor: actorLabel(actor),
      action: "node.pair.rejected",
      objectKind: "node_pair_request",
      objectId: requestId,
      result: "rejected",
      authorization: "owner",
      detail: { peer_node_id: view.peer_node_id, reason: reason ?? null },
    });
    this.appendEvent("node.pair.rejected", { request: view }, view.peer_node_id);
    return view;
  }

  /* --------------------------------------------------- 节点管理与撤销信任 */

  listPeers(): NodePeer[] {
    const rows = this.store.db
      .prepare("SELECT * FROM node_peers ORDER BY updated_at DESC")
      .all() as unknown as Record<string, unknown>[];
    return rows.map(toPeerView);
  }

  getPeer(peerId: string): NodePeer {
    const row = this.store.db
      .prepare("SELECT * FROM node_peers WHERE id = ?")
      .get(peerId) as unknown as Record<string, unknown> | undefined;
    if (row === undefined) {
      throw new HttpError(ERROR_CODES.NODE_NOT_FOUND, loc("节点不存在", "Node peer not found"));
    }
    return toPeerView(row);
  }

  findPeerByNodeId(nodeId: string): NodePeer | null {
    const row = this.store.db
      .prepare("SELECT * FROM node_peers WHERE node_id = ?")
      .get(nodeId) as unknown as Record<string, unknown> | undefined;
    return row ? toPeerView(row) : null;
  }

  /** 手动添加出站节点（处于 pending 待配对态，诚实表示尚未建立信任）。 */
  addOutboundPeer(body: AddManualNodeBody, actor: Actor = { kind: "owner", id: "owner" }): NodePeer {
    const ts = this.now();
    const nodeId = body.expected_node_id ?? `pending_${randomUUID()}`;
    const existing = this.store.db
      .prepare("SELECT * FROM node_peers WHERE node_id = ?")
      .get(nodeId) as unknown as Record<string, unknown> | undefined;
    const peerId = existing ? String(existing["id"]) : `peer_${randomUUID()}`;
    if (existing) {
      this.store.db
        .prepare(
          `UPDATE node_peers
              SET display_name = ?, role = ?, address = ?, port = ?, tls = ?,
                  direction = CASE WHEN direction = 'inbound' THEN 'mutual' ELSE direction END,
                  updated_at = ?
            WHERE id = ?`,
        )
        .run(body.display_name, body.role, body.address, body.port, body.tls ? 1 : 0, ts, peerId);
    } else {
      this.store.db
        .prepare(
          `INSERT INTO node_peers
           (id, node_id, display_name, role, direction, address, port, tls, trust_status,
            credential_id, credential_fingerprint, scopes_json, capabilities_json,
            connection_state, reconnect_attempt, last_error, protocol_version,
            device_model, os_version, app_version, paired_at, connected_at, last_seen_at,
            revoked_at, revoked_reason, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'outbound', ?, ?, ?, 'pending', NULL, NULL, '[]', '{}', 'disconnected', 0, NULL, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
        )
        .run(peerId, nodeId, body.display_name, body.role, body.address, body.port, body.tls ? 1 : 0, NODE_PROTOCOL_VERSION, ts, ts);
    }
    const peer = this.getPeer(peerId);
    this.audit?.record({
      actor: actorLabel(actor),
      action: "node.peer.manual_added",
      objectKind: "node_peer",
      objectId: peerId,
      result: "executed",
      authorization: "owner",
      detail: { address: body.address, port: body.port, tls: body.tls, role: body.role },
    });
    this.appendEvent("node.peer.updated", { peer }, null);
    return peer;
  }

  updatePeer(peerId: string, patch: PatchNodePeerBody): NodePeer {
    const existing = this.getPeer(peerId);
    const ts = this.now();
    this.store.db
      .prepare(
        `UPDATE node_peers
            SET display_name = ?, address = ?, port = ?, tls = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        patch.display_name ?? existing.display_name,
        patch.address ?? existing.address,
        patch.port ?? existing.port,
        (patch.tls ?? existing.tls) ? 1 : 0,
        ts,
        peerId,
      );
    const updated = this.getPeer(peerId);
    this.appendEvent("node.peer.updated", { peer: updated }, updated.node_id);
    return updated;
  }

  /** 更新连接/重连退避状态，并回报下一次退避建议（retry_exhausted 后交给用户处理）。 */
  updateReconnectState(
    peerId: string,
    input: UpdateReconnectStateBody,
  ): { peer: NodePeer; next_retry_delay_ms: number | null; reconnect_policy: typeof DEFAULT_RECONNECT_POLICY } {
    const current = this.getPeer(peerId);
    const ts = this.now();
    let nextState = input.connection_state;
    const attempt = input.reconnect_attempt ?? current.reconnect_attempt;
    if (current.trust_status === "revoked" && nextState === "connected") {
      throw new HttpError(
        ERROR_CODES.NODE_REVOKED,
        loc("该设备信任已撤销，不能标记为已连接", "Peer trust is revoked and cannot connect"),
      );
    }
    if (nextState === "reconnecting" && attempt >= DEFAULT_RECONNECT_POLICY.max_retries) {
      nextState = "retry_exhausted";
    }
    this.store.db
      .prepare(
        `UPDATE node_peers
            SET connection_state = ?, reconnect_attempt = ?, last_error = ?,
                connected_at = CASE WHEN ? = 'connected' THEN ? ELSE connected_at END,
                last_seen_at = CASE WHEN ? = 'connected' THEN ? ELSE last_seen_at END,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(
        nextState,
        nextState === "connected" ? 0 : attempt,
        input.last_error !== undefined ? input.last_error : nextState === "connected" ? null : current.last_error,
        nextState,
        ts,
        nextState,
        ts,
        ts,
        peerId,
      );
    const peer = this.getPeer(peerId);
    const nextDelay =
      nextState === "reconnecting" ? computeReconnectDelayMs(attempt, DEFAULT_RECONNECT_POLICY) : null;
    if (nextState === "connected") {
      this.appendEvent("node.peer.connected", { peer_id: peer.id, node_id: peer.node_id }, peer.node_id);
    } else if (nextState === "disconnected" || nextState === "retry_exhausted") {
      this.appendEvent(
        "node.peer.disconnected",
        { peer_id: peer.id, node_id: peer.node_id, connection_state: nextState, reconnect_attempt: attempt, last_error: peer.last_error },
        peer.node_id,
      );
    } else {
      this.appendEvent("node.peer.updated", { peer }, peer.node_id);
    }
    return { peer, next_retry_delay_ms: nextDelay, reconnect_policy: DEFAULT_RECONNECT_POLICY };
  }

  /** 更新设备握手上报的能力/时间（仅内部 NodeWsHub 调用）。 */
  recordPeerSeen(peerId: string, capabilities?: NodeCapabilities, connected?: boolean): NodePeer {
    const current = this.getPeer(peerId);
    const ts = this.now();
    const state: NodeConnectionState =
      current.trust_status === "revoked"
        ? "untrusted"
        : connected === true
          ? "connected"
          : connected === false
            ? "disconnected"
            : current.connection_state;
    this.store.db
      .prepare(
        `UPDATE node_peers
            SET capabilities_json = ?, connection_state = ?,
                reconnect_attempt = CASE WHEN ? = 'connected' THEN 0 ELSE reconnect_attempt END,
                connected_at = CASE WHEN ? = 'connected' THEN ? ELSE connected_at END,
                last_seen_at = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        capabilities ? JSON.stringify(capabilities) : JSON.stringify(current.capabilities),
        state,
        state,
        state,
        ts,
        ts,
        ts,
        peerId,
      );
    const updated = this.getPeer(peerId);
    if (connected === true) {
      this.appendEvent("node.peer.connected", { peer_id: updated.id, node_id: updated.node_id }, updated.node_id);
    } else if (connected === false && current.connection_state === "connected") {
      this.appendEvent(
        "node.peer.disconnected",
        { peer_id: updated.id, node_id: updated.node_id, connection_state: state },
        updated.node_id,
      );
    }
    return updated;
  }

  /**
   * 撤销某设备的信任：
   * 立即失效 nxd_ 凭据、通知 WS Hub 断开连接、通知手机操控服务终止该设备全部活跃会话。
   */
  revokePeer(
    peerId: string,
    reason = "用户撤销设备信任",
    actor: Actor = { kind: "owner", id: "owner" },
  ): NodePeer {
    const ts = this.now();
    const peer = this.store.transaction(() => {
      const current = this.getPeer(peerId);
      this.identity.revokeRemoteDeviceCredentials(peerId);
      this.store.db
        .prepare(
          `UPDATE node_peers
              SET trust_status = 'revoked',
                  credential_id = NULL,
                  connection_state = 'untrusted',
                  revoked_at = ?,
                  revoked_reason = ?,
                  updated_at = ?
            WHERE id = ?`,
        )
        .run(ts, reason, ts, peerId);
      return this.getPeer(current.id);
    });
    this.audit?.record({
      actor: actorLabel(actor),
      action: "node.pair.revoked",
      objectKind: "node_peer",
      objectId: peer.id,
      result: "executed",
      authorization: actorLabel(actor),
      detail: { peer_node_id: peer.node_id, reason },
    });
    this.appendEvent("node.pair.revoked", { peer_id: peer.id, node_id: peer.node_id, reason }, peer.node_id);
    for (const listener of this.revokedListeners) {
      try {
        listener(peer, reason);
      } catch {
        // 单回调异常不挡其余断开与会话终止。
      }
    }
    return peer;
  }

  /* --------------------------------------------------- 版本化 RPC 调度 */

  async handleRpcRequest(
    actor: Extract<Actor, { kind: "remote-device" }>,
    rawRequest: unknown,
  ): Promise<NodeRpcResponse | NodeRpcErrorResponse> {
    const ts = this.now();
    const rawId =
      rawRequest !== null && typeof rawRequest === "object" && typeof (rawRequest as { id?: unknown }).id === "string"
        ? (rawRequest as { id: string }).id
        : "unknown";
    const parsed = nodeRpcRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      const rawV =
        rawRequest !== null && typeof rawRequest === "object" ? (rawRequest as { v?: unknown }).v : undefined;
      const incompatible = rawV !== undefined && rawV !== NODE_PROTOCOL_VERSION;
      return {
        v: NODE_PROTOCOL_VERSION,
        kind: "rpc.error",
        id: rawId,
        ok: false,
        error: {
          code: incompatible ? ERROR_CODES.NODE_PROTOCOL_INCOMPATIBLE : ERROR_CODES.VALIDATION_INVALID_REQUEST,
          message: incompatible
            ? `不支持的节点协议版本：${String(rawV)}（当前支持 v${NODE_PROTOCOL_VERSION}）`
            : "节点 RPC 请求格式非法",
          hint: incompatible ? "请对齐节点协议版本 v1" : null,
          details: { issues: parsed.error.issues.slice(0, 5) },
          retryable: false,
        },
        ts,
      };
    }

    const req: NodeRpcRequest = parsed.data;
    const requireScope = (scope: string): void => {
      if (!actor.scopes.includes(scope)) {
        throw new HttpError(
          ERROR_CODES.AUTH_FORBIDDEN,
          loc(`该设备凭据缺少范围 ${scope}`, `Device credential lacks scope ${scope}`),
        );
      }
    };

    try {
      let result: unknown;
      switch (req.method) {
        case "node.ping":
          requireScope("node:rpc");
          result = { ok: true, server_time: ts, node_id: this.ensureIdentity().node_id };
          break;
        case "node.info":
          requireScope("node:rpc");
          result = this.localNode();
          break;
        case "node.capabilities":
          requireScope("node:rpc");
          result = { capabilities: this.localNode().capabilities };
          break;
        case "node.pair.revoke_self":
          result = { peer: this.revokePeer(actor.id, "设备主动撤销配对信任", actor) };
          break;
        case "sessions.list":
          requireScope("sessions:read");
          result = {
            sessions: this.store.listSessions().slice(0, 50).map((s) => ({
              id: s.id,
              title: s.title,
              harness: s.harness,
              status: s.status,
              updated_at: s.updated_at,
            })),
          };
          break;
        case "sessions.get": {
          requireScope("sessions:read");
          const sessionId = typeof req.params["session_id"] === "string" ? req.params["session_id"] : "";
          const session = sessionId ? this.store.getSession(sessionId) : undefined;
          if (!session) {
            throw new HttpError(ERROR_CODES.SESSION_NOT_FOUND, loc("会话不存在", "Session not found"));
          }
          result = {
            session: {
              id: session.id,
              title: session.title,
              harness: session.harness,
              status: session.status,
              updated_at: session.updated_at,
            },
          };
          break;
        }
        case "tasks.list": {
          requireScope("tasks:read");
          const rows = this.store.db
            .prepare("SELECT id, team_id, title, status, priority, updated_at FROM team_tasks ORDER BY updated_at DESC LIMIT 50")
            .all() as unknown as Record<string, unknown>[];
          result = { tasks: rows };
          break;
        }
        case "approvals.list": {
          requireScope("approvals:read");
          const rows = this.store.db
            .prepare(
              `SELECT id, kind, status, session_id, mission_id, summary, risk, version, action_hash, expires_at, created_at
                 FROM approval_items WHERE status = 'pending' ORDER BY created_at DESC LIMIT 50`,
            )
            .all() as unknown as Record<string, unknown>[];
          result = { items: rows };
          break;
        }
        case "files.list":
          requireScope("files:transfer");
          if (this.workspace === null) {
            throw new HttpError(
              ERROR_CODES.HARNESS_NOT_SUPPORTED,
              loc("当前节点未启用工作区文件服务", "Node workspace file service is not enabled"),
            );
          }
          result = this.workspace.listFiles(req.params);
          break;
        case "files.read":
          requireScope("files:transfer");
          if (this.workspace === null) {
            throw new HttpError(
              ERROR_CODES.HARNESS_NOT_SUPPORTED,
              loc("当前节点未启用工作区文件服务", "Node workspace file service is not enabled"),
            );
          }
          result = this.workspace.readFilePreview(req.params);
          break;
        case "files.mkdir":
          requireScope("files:transfer");
          if (this.workspace === null) {
            throw new HttpError(
              ERROR_CODES.HARNESS_NOT_SUPPORTED,
              loc("当前节点未启用工作区文件服务", "Node workspace file service is not enabled"),
            );
          }
          result = this.workspace.createDirectory(req.params);
          break;
        case "files.delete":
          requireScope("files:transfer");
          if (this.workspace === null) {
            throw new HttpError(
              ERROR_CODES.HARNESS_NOT_SUPPORTED,
              loc("当前节点未启用工作区文件服务", "Node workspace file service is not enabled"),
            );
          }
          result = this.workspace.deletePath(req.params);
          break;
        case "files.upload.init":
          requireScope("files:transfer");
          if (this.workspace === null) {
            throw new HttpError(
              ERROR_CODES.HARNESS_NOT_SUPPORTED,
              loc("当前节点未启用工作区文件服务", "Node workspace file service is not enabled"),
            );
          }
          result = this.workspace.uploadInit(actor.id, req.params);
          break;
        case "files.upload.chunk":
          requireScope("files:transfer");
          if (this.workspace === null) {
            throw new HttpError(
              ERROR_CODES.HARNESS_NOT_SUPPORTED,
              loc("当前节点未启用工作区文件服务", "Node workspace file service is not enabled"),
            );
          }
          result = this.workspace.uploadChunk(actor.id, req.params);
          break;
        case "files.upload.finish":
          requireScope("files:transfer");
          if (this.workspace === null) {
            throw new HttpError(
              ERROR_CODES.HARNESS_NOT_SUPPORTED,
              loc("当前节点未启用工作区文件服务", "Node workspace file service is not enabled"),
            );
          }
          result = this.workspace.uploadFinish(actor.id, req.params);
          break;
        case "files.upload.cancel":
          requireScope("files:transfer");
          if (this.workspace === null) {
            throw new HttpError(
              ERROR_CODES.HARNESS_NOT_SUPPORTED,
              loc("当前节点未启用工作区文件服务", "Node workspace file service is not enabled"),
            );
          }
          result = this.workspace.uploadCancel(actor.id, req.params);
          break;
        case "terminal.exec":
          requireScope("terminal:exec");
          if (this.workspace === null) {
            throw new HttpError(
              ERROR_CODES.HARNESS_NOT_SUPPORTED,
              loc("当前节点未启用终端工作区服务", "Node terminal workspace service is not enabled"),
            );
          }
          result = await this.workspace.execTerminal(req.params);
          break;
        case "bridge.status":
        case "phone_control.auth_response":
        case "phone_control.action_result":
        case "phone_control.stop":
        case "phone_control.status":
        case "phone_control.policy_sync":
        case "phone_control.overlay_state":
        case "phone_control.bridge_state":
        case "phone_control.request_auth":
        case "phone_control.submit_action":
        case "phone_control.confirm_external": {
          if (this.phoneControlRpcHandler === null) {
            throw new HttpError(
              ERROR_CODES.NODE_RPC_FAILED,
              loc("手机操控服务尚未挂载", "Phone control service is not attached"),
            );
          }
          result = await this.phoneControlRpcHandler(actor, req.method, req.params);
          break;
        }
        default:
          throw new HttpError(
            ERROR_CODES.VALIDATION_INVALID_REQUEST,
            loc(`不支持的节点 RPC 方法：${String(req.method)}`, `Unsupported node RPC method: ${String(req.method)}`),
          );
      }
      return {
        v: NODE_PROTOCOL_VERSION,
        kind: "rpc.response",
        id: req.id,
        ok: true,
        result,
        ts: this.now(),
      };
    } catch (error) {
      if (error instanceof HttpError) {
        return {
          v: NODE_PROTOCOL_VERSION,
          kind: "rpc.error",
          id: req.id,
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            hint: error.hint,
            details: error.details,
            retryable: error.code === ERROR_CODES.NODE_OFFLINE,
          },
          ts: this.now(),
        };
      }
      return {
        v: NODE_PROTOCOL_VERSION,
        kind: "rpc.error",
        id: req.id,
        ok: false,
        error: {
          code: ERROR_CODES.INTERNAL_ERROR,
          message: error instanceof Error ? error.message : String(error),
          hint: null,
          details: {},
          retryable: false,
        },
        ts: this.now(),
      };
    }
  }
}
