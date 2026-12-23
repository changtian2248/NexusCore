/**
 * 多端节点通信协议契约 v1（阶段 1：节点连接基础）。
 *
 * 设计要点：
 * - 手机、电脑、服务器都是对等节点（均可主动连接、提供连接入口、按许可承接任务）。
 * - 长期设备配对信任（remote-device / nxd_）与单次任务手机操控授权是两套独立状态；
 *   本文件只定义节点模型、扫码/手动连接地址、配对批准/撤销、版本化 RPC/事件信封与重连策略。
 * - 不依赖中心中继，不要求官方托管服务器；二维码携带直连地址（局域网或用户自建服务地址）。
 */
import { z } from "zod";

/** 节点通信协议主版本号。 */
export const NODE_PROTOCOL_VERSION = 1 as const;
/** 当前端支持的全部节点协议版本（按优先级降序）。 */
export const NODE_SUPPORTED_PROTOCOL_VERSIONS = [1] as const;

/** 节点角色。三端均可运行 NexusCore 内核。 */
export const NODE_ROLES = ["desktop", "server", "mobile"] as const;
export type NodeRole = (typeof NODE_ROLES)[number];

/** 节点关系方向：被连入、主动连出、或双向互通。 */
export const NODE_DIRECTIONS = ["inbound", "outbound", "mutual"] as const;
export type NodeDirection = (typeof NODE_DIRECTIONS)[number];

/** 配对请求与设备信任状态。 */
export const NODE_PAIR_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "expired",
  "revoked",
  "cancelled",
] as const;
export type NodePairStatus = (typeof NODE_PAIR_STATUSES)[number];

/** 节点连接状态（含自动退避重连及失败后交给用户处理的状态）。 */
export const NODE_CONNECTION_STATES = [
  "disconnected",
  "connecting",
  "reconnecting",
  "connected",
  "retry_exhausted",
  "untrusted",
] as const;
export type NodeConnectionState = (typeof NODE_CONNECTION_STATES)[number];

/**
 * 远程设备凭据（nxd_）允许申请的能力范围。
 * 注意：phone_control:execute 仅表示「可参与手机操控协议」，
 * 绝不代表已取得某任务的手机操控授权；实际操控仍须 App 内逐任务授权。
 */
export const NODE_SCOPES = [
  "node:rpc",
  "node:events",
  "sessions:read",
  "sessions:write",
  "tasks:read",
  "approvals:read",
  "approvals:decide",
  "phone_control:request",
  "phone_control:execute",
  "bridge:status",
  "files:transfer",
  "terminal:exec",
] as const;
export type NodeScope = (typeof NODE_SCOPES)[number];

export const DEFAULT_PAIRED_DEVICE_SCOPES: readonly NodeScope[] = [
  "node:rpc",
  "node:events",
  "sessions:read",
  "sessions:write",
  "tasks:read",
  "approvals:read",
  "phone_control:execute",
  "bridge:status",
  "files:transfer",
];

/** 默认重连退避策略：先自动重试，仍失败后进入 retry_exhausted 交给用户处理。 */
export const reconnectPolicySchema = z
  .object({
    initial_delay_ms: z.number().int().min(100).max(60_000).default(1_000),
    max_delay_ms: z.number().int().min(1_000).max(300_000).default(30_000),
    backoff_multiplier: z.number().min(1).max(4).default(2),
    max_retries: z.number().int().min(0).max(20).default(5),
    jitter_ratio: z.number().min(0).max(0.5).default(0.2),
  })
  .strict();
export type ReconnectPolicy = z.infer<typeof reconnectPolicySchema>;

export const DEFAULT_RECONNECT_POLICY: ReconnectPolicy = {
  initial_delay_ms: 1_000,
  max_delay_ms: 30_000,
  backoff_multiplier: 2,
  max_retries: 5,
  jitter_ratio: 0.2,
};

/** 节点协议版本协商：选两端都支持的最高版本；无交集返回 null。 */
export function negotiateNodeProtocolVersion(
  remoteVersions: readonly number[],
  localVersions: readonly number[] = NODE_SUPPORTED_PROTOCOL_VERSIONS,
): number | null {
  const localSet = new Set(localVersions);
  const common = remoteVersions.filter((v) => Number.isInteger(v) && localSet.has(v));
  if (common.length === 0) return null;
  return Math.max(...common);
}

/** 二维码配对 URI 协议头。 */
export const NODE_URI_SCHEME = "nexuscore://pair" as const;

/** 严格校验主机名或 IPv4/IPv6 字面量（拒绝空白、斜杠、协议头、用户信息注入）。 */
export function isValidNodeHost(host: string): boolean {
  const trimmed = host.trim();
  if (trimmed === "" || trimmed.length > 253) return false;
  if (/[\s/@?#\\]/.test(trimmed) || trimmed.includes("://")) return false;
  // IPv6 字面量允许带方括号或不带方括号，但至少要包含冒号且字符合法。
  const ipv6 = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (ipv6.includes(":")) {
    return /^[0-9a-fA-F:]+(%[a-zA-Z0-9._-]+)?$/.test(ipv6);
  }
  return /^[a-zA-Z0-9.-]+$/.test(trimmed) && !trimmed.startsWith(".") && !trimmed.endsWith(".");
}

export function formatNodeEndpoint(host: string, port: number, tls: boolean): string {
  const cleanHost = host.trim().replace(/^\[|\]$/g, "");
  const formattedHost = cleanHost.includes(":") ? `[${cleanHost}]` : cleanHost;
  return `${tls ? "https" : "http"}://${formattedHost}:${port}`;
}

export const nodeAddressSchema = z
  .string()
  .min(1)
  .max(253)
  .refine(isValidNodeHost, "节点地址格式非法（禁止空白、协议头、路径或用户信息）");

export const nodePortSchema = z.number().int().min(1).max(65535);

/** 节点能力声明。设备不支持的能力如实省略或置 false，不得假装支持。 */
export const nodeCapabilitiesSchema = z
  .object({
    rpc_v1: z.boolean().default(true),
    events_replay: z.boolean().default(true),
    remote_sessions: z.boolean().default(false),
    phone_control_bridge: z.boolean().default(false),
    system_bridge_shizuku: z.boolean().default(false),
    system_bridge_adb: z.boolean().default(false),
    proot_runtime: z.boolean().default(false),
    file_transfer: z.boolean().default(false),
  })
  .strict();
export type NodeCapabilities = z.infer<typeof nodeCapabilitiesSchema>;

/** 本机节点身份信息。 */
export const localNodeInfoSchema = z
  .object({
    node_id: z.string().min(1).max(128),
    display_name: z.string().min(1).max(120),
    role: z.enum(NODE_ROLES),
    protocol_version: z.number().int().min(1),
    supported_protocol_versions: z.array(z.number().int().min(1)).min(1),
    api_version: z.string().min(1),
    server_version: z.string().min(1),
    capabilities: nodeCapabilitiesSchema,
    listen_addresses: z.array(z.string()).default([]),
    created_at: z.string().min(1),
  })
  .strict();
export type LocalNodeInfo = z.infer<typeof localNodeInfoSchema>;

export const patchLocalNodeBodySchema = z
  .object({
    display_name: z.string().trim().min(1).max(120).optional(),
    role: z.enum(NODE_ROLES).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, "至少提供一个可修改字段");
export type PatchLocalNodeBody = z.infer<typeof patchLocalNodeBodySchema>;

/** 二维码配对载荷。只携带直连地址与一次性/短时配对码，绝不含长期主人令牌。 */
export const nodeQrPayloadSchema = z
  .object({
    v: z.literal(NODE_PROTOCOL_VERSION),
    node_id: z.string().min(1).max(128),
    display_name: z.string().min(1).max(120),
    role: z.enum(NODE_ROLES),
    address: nodeAddressSchema,
    port: nodePortSchema,
    tls: z.boolean(),
    pair_code: z.string().min(6).max(64),
    expires_at: z.string().min(1),
  })
  .strict();
export type NodeQrPayload = z.infer<typeof nodeQrPayloadSchema>;

/** 将配对载荷编码为二维码 URI（nexuscore://pair?...）。 */
export function buildNodeConnectUri(payload: NodeQrPayload): string {
  const parsed = nodeQrPayloadSchema.parse(payload);
  const params = new URLSearchParams({
    v: String(parsed.v),
    node_id: parsed.node_id,
    name: parsed.display_name,
    role: parsed.role,
    host: parsed.address,
    port: String(parsed.port),
    tls: parsed.tls ? "1" : "0",
    code: parsed.pair_code,
    exp: parsed.expires_at,
  });
  return `${NODE_URI_SCHEME}?${params.toString()}`;
}

/** 解析扫码得到的 nexuscore://pair URI；任何字段缺失或非法均抛 Error。 */
export function parseNodeConnectUri(uri: string): NodeQrPayload {
  const trimmed = uri.trim();
  if (!trimmed.startsWith(`${NODE_URI_SCHEME}?`)) {
    throw new Error("二维码格式不支持：需要 nexuscore://pair? 开头的连接地址");
  }
  const query = trimmed.slice(NODE_URI_SCHEME.length + 1);
  const params = new URLSearchParams(query);
  const vRaw = Number(params.get("v"));
  const portRaw = Number(params.get("port"));
  const tlsRaw = params.get("tls");
  if (tlsRaw !== "0" && tlsRaw !== "1" && tlsRaw !== "true" && tlsRaw !== "false") {
    throw new Error("二维码缺少合法的 tls 参数");
  }
  const roleRaw = params.get("role") ?? "";
  return nodeQrPayloadSchema.parse({
    v: vRaw,
    node_id: params.get("node_id") ?? "",
    display_name: params.get("name") ?? "",
    role: roleRaw,
    address: params.get("host") ?? "",
    port: portRaw,
    tls: tlsRaw === "1" || tlsRaw === "true",
    pair_code: params.get("code") ?? "",
    expires_at: params.get("exp") ?? "",
  });
}

/** 已保存/已配对的对端节点视图。绝不包含凭据哈希或明文。 */
export const nodePeerSchema = z
  .object({
    id: z.string().min(1),
    node_id: z.string().min(1),
    display_name: z.string().min(1),
    role: z.enum(NODE_ROLES),
    direction: z.enum(NODE_DIRECTIONS),
    address: z.string().nullable(),
    port: z.number().int().min(1).max(65535).nullable(),
    tls: z.boolean(),
    endpoint: z.string().nullable(),
    trust_status: z.enum(NODE_PAIR_STATUSES),
    credential_id: z.string().nullable(),
    credential_fingerprint: z.string().nullable(),
    scopes: z.array(z.string()),
    capabilities: nodeCapabilitiesSchema,
    connection_state: z.enum(NODE_CONNECTION_STATES),
    reconnect_attempt: z.number().int().min(0),
    last_error: z.string().nullable(),
    protocol_version: z.number().int().min(1),
    device_model: z.string().nullable(),
    os_version: z.string().nullable(),
    app_version: z.string().nullable(),
    paired_at: z.string().nullable(),
    connected_at: z.string().nullable(),
    last_seen_at: z.string().nullable(),
    revoked_at: z.string().nullable(),
    revoked_reason: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
export type NodePeer = z.infer<typeof nodePeerSchema>;

/** 节点配对邀请（宿主生成，用于生成二维码或手动输入配对码）。 */
export const nodePairInviteSchema = z
  .object({
    id: z.string().min(1),
    node_id: z.string().min(1),
    display_name_hint: z.string().nullable(),
    address: z.string(),
    port: z.number().int().min(1).max(65535),
    tls: z.boolean(),
    code_hint: z.string(),
    max_uses: z.number().int().min(1).max(10),
    uses_count: z.number().int().min(0),
    expires_at: z.string(),
    revoked_at: z.string().nullable(),
    created_at: z.string(),
  })
  .strict();
export type NodePairInvite = z.infer<typeof nodePairInviteSchema>;

export const createPairInviteBodySchema = z
  .object({
    address: nodeAddressSchema.optional(),
    port: nodePortSchema.optional(),
    tls: z.boolean().default(false),
    ttl_seconds: z.number().int().min(60).max(3600).default(300),
    max_uses: z.number().int().min(1).max(10).default(1),
    display_name_hint: z.string().trim().max(120).optional(),
  })
  .strict();
export type CreatePairInviteBody = z.infer<typeof createPairInviteBodySchema>;

/** 配对申请记录（不含 poll_token 哈希或明文）。 */
export const nodePairRequestSchema = z
  .object({
    id: z.string().min(1),
    invite_id: z.string().min(1),
    peer_node_id: z.string().min(1),
    display_name: z.string().min(1),
    role: z.enum(NODE_ROLES),
    address: z.string().nullable(),
    port: z.number().int().min(1).max(65535).nullable(),
    tls: z.boolean(),
    device_model: z.string().nullable(),
    os_version: z.string().nullable(),
    app_version: z.string().nullable(),
    capabilities: nodeCapabilitiesSchema,
    protocol_version: z.number().int().min(1),
    status: z.enum(NODE_PAIR_STATUSES),
    issued_peer_id: z.string().nullable(),
    decision_reason: z.string().nullable(),
    decided_by: z.string().nullable(),
    decided_at: z.string().nullable(),
    credential_delivered_at: z.string().nullable(),
    expires_at: z.string(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
export type NodePairRequest = z.infer<typeof nodePairRequestSchema>;

export const submitPairRequestBodySchema = z
  .object({
    pair_code: z.string().trim().min(6).max(64),
    node_id: z.string().trim().min(1).max(128),
    display_name: z.string().trim().min(1).max(120),
    role: z.enum(NODE_ROLES),
    address: nodeAddressSchema.optional(),
    port: nodePortSchema.optional(),
    tls: z.boolean().default(false),
    device_model: z.string().trim().max(120).optional(),
    os_version: z.string().trim().max(120).optional(),
    app_version: z.string().trim().max(64).optional(),
    capabilities: nodeCapabilitiesSchema.optional(),
    supported_protocol_versions: z.array(z.number().int().min(1)).min(1).default([NODE_PROTOCOL_VERSION]),
  })
  .strict();
export type SubmitPairRequestBody = z.infer<typeof submitPairRequestBodySchema>;

export const approvePairRequestBodySchema = z
  .object({
    display_name_override: z.string().trim().min(1).max(120).optional(),
    scopes: z.array(z.enum(NODE_SCOPES)).min(1).optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type ApprovePairRequestBody = z.infer<typeof approvePairRequestBodySchema>;

export const rejectPairRequestBodySchema = z
  .object({
    reason: z.string().trim().max(300).optional(),
  })
  .strict();
export type RejectPairRequestBody = z.infer<typeof rejectPairRequestBodySchema>;

/** 手动添加出站节点（主要用于服务器或可达的其他节点）。 */
export const addManualNodeBodySchema = z
  .object({
    display_name: z.string().trim().min(1).max(120),
    address: nodeAddressSchema,
    port: nodePortSchema,
    tls: z.boolean().default(false),
    role: z.enum(NODE_ROLES).default("server"),
    expected_node_id: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type AddManualNodeBody = z.infer<typeof addManualNodeBodySchema>;

export const patchNodePeerBodySchema = z
  .object({
    display_name: z.string().trim().min(1).max(120).optional(),
    address: nodeAddressSchema.optional(),
    port: nodePortSchema.optional(),
    tls: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, "至少提供一个可修改字段");
export type PatchNodePeerBody = z.infer<typeof patchNodePeerBodySchema>;

export const revokeNodePeerBodySchema = z
  .object({
    reason: z.string().trim().max(300).optional(),
  })
  .strict();
export type RevokeNodePeerBody = z.infer<typeof revokeNodePeerBodySchema>;

export const updateReconnectStateBodySchema = z
  .object({
    connection_state: z.enum(NODE_CONNECTION_STATES),
    reconnect_attempt: z.number().int().min(0).max(100).optional(),
    last_error: z.string().max(500).nullable().optional(),
  })
  .strict();
export type UpdateReconnectStateBody = z.infer<typeof updateReconnectStateBodySchema>;

/* ------------------------------------------------------ 版本化 RPC 与事件 */

export const NODE_RPC_METHODS = [
  "node.ping",
  "node.info",
  "node.capabilities",
  "node.pair.revoke_self",
  "sessions.list",
  "sessions.get",
  "tasks.list",
  "approvals.list",
  "bridge.status",
  "files.list",
  "files.read",
  "files.mkdir",
  "files.delete",
  "files.upload.init",
  "files.upload.chunk",
  "files.upload.finish",
  "files.upload.cancel",
  "terminal.exec",
  "phone_control.request_auth",
  "phone_control.auth_response",
  "phone_control.submit_action",
  "phone_control.action_result",
  "phone_control.confirm_external",
  "phone_control.stop",
  "phone_control.status",
  "phone_control.policy_sync",
  "phone_control.overlay_state",
  "phone_control.bridge_state",
] as const;
export type NodeRpcMethod = (typeof NODE_RPC_METHODS)[number];

export const NODE_EVENT_TYPES = [
  "node.peer.updated",
  "node.peer.connected",
  "node.peer.disconnected",
  "node.pair.requested",
  "node.pair.approved",
  "node.pair.rejected",
  "node.pair.revoked",
  "phone_control.session.updated",
  "phone_control.auth.requested",
  "phone_control.auth.decided",
  "phone_control.action.updated",
  "phone_control.external_confirm.requested",
  "phone_control.external_confirm.decided",
  "phone_control.stopped",
  "phone_control.bridge.state_changed",
  "phone_control.overlay.state_changed",
] as const;
export type NodeEventType = (typeof NODE_EVENT_TYPES)[number];

export const nodeProtocolEventSchema = z
  .object({
    v: z.literal(NODE_PROTOCOL_VERSION),
    kind: z.literal("event"),
    seq: z.number().int().min(1),
    event_id: z.string().min(1),
    type: z.enum(NODE_EVENT_TYPES),
    ts: z.string().min(1),
    source_node_id: z.string().min(1),
    target_node_id: z.string().nullable().default(null),
    data: z.record(z.unknown()),
  })
  .strict();
export type NodeProtocolEvent = z.infer<typeof nodeProtocolEventSchema>;

export const nodeRpcErrorSchema = z
  .object({
    code: z.string().min(1),
    message: z.string(),
    hint: z.string().nullable().default(null),
    details: z.record(z.unknown()).default({}),
    retryable: z.boolean().default(false),
  })
  .strict();
export type NodeRpcError = z.infer<typeof nodeRpcErrorSchema>;

export const nodeRpcRequestSchema = z
  .object({
    v: z.literal(NODE_PROTOCOL_VERSION),
    kind: z.literal("rpc.request"),
    id: z.string().min(1).max(128),
    method: z.enum(NODE_RPC_METHODS),
    params: z.record(z.unknown()).default({}),
    ts: z.string().min(1),
    correlation_id: z.string().max(128).optional(),
  })
  .strict();
export type NodeRpcRequest = z.infer<typeof nodeRpcRequestSchema>;

export const nodeRpcResponseSchema = z
  .object({
    v: z.literal(NODE_PROTOCOL_VERSION),
    kind: z.literal("rpc.response"),
    id: z.string().min(1).max(128),
    ok: z.literal(true),
    result: z.unknown(),
    ts: z.string().min(1),
  })
  .strict();
export type NodeRpcResponse = z.infer<typeof nodeRpcResponseSchema>;

export const nodeRpcErrorResponseSchema = z
  .object({
    v: z.literal(NODE_PROTOCOL_VERSION),
    kind: z.literal("rpc.error"),
    id: z.string().min(1).max(128),
    ok: z.literal(false),
    error: nodeRpcErrorSchema,
    ts: z.string().min(1),
  })
  .strict();
export type NodeRpcErrorResponse = z.infer<typeof nodeRpcErrorResponseSchema>;

export const nodeWsHelloSchema = z
  .object({
    v: z.literal(NODE_PROTOCOL_VERSION),
    kind: z.literal("node.hello"),
    node_id: z.string().min(1).max(128),
    display_name: z.string().min(1).max(120),
    role: z.enum(NODE_ROLES),
    supported_protocol_versions: z.array(z.number().int().min(1)).min(1),
    capabilities: nodeCapabilitiesSchema.optional(),
    after_node_seq: z.number().int().min(0).default(0),
    ts: z.string().min(1),
  })
  .strict();
export type NodeWsHello = z.infer<typeof nodeWsHelloSchema>;

export const nodeWsWelcomeSchema = z
  .object({
    v: z.literal(NODE_PROTOCOL_VERSION),
    kind: z.literal("node.welcome"),
    negotiated_version: z.number().int().min(1),
    server_node: localNodeInfoSchema,
    peer_id: z.string().min(1),
    head_seq: z.number().int().min(0),
    heartbeat_interval_ms: z.number().int().min(1_000),
    reconnect_policy: reconnectPolicySchema,
    ts: z.string().min(1),
  })
  .strict();
export type NodeWsWelcome = z.infer<typeof nodeWsWelcomeSchema>;

export const nodeWsPingSchema = z
  .object({
    v: z.literal(NODE_PROTOCOL_VERSION),
    kind: z.literal("ping"),
    ts: z.string().min(1),
  })
  .strict();

export const nodeWsPongSchema = z
  .object({
    v: z.literal(NODE_PROTOCOL_VERSION),
    kind: z.literal("pong"),
    ts: z.string().min(1),
  })
  .strict();

export const nodeWsFrameSchema = z.discriminatedUnion("kind", [
  nodeWsHelloSchema,
  nodeWsWelcomeSchema,
  nodeRpcRequestSchema,
  nodeRpcResponseSchema,
  nodeRpcErrorResponseSchema,
  nodeProtocolEventSchema,
  nodeWsPingSchema,
  nodeWsPongSchema,
]);
export type NodeWsFrame = z.infer<typeof nodeWsFrameSchema>;

/** HTTP /api/v1/node-rpc/call 请求体（与 WS 共用同一版本化信封）。 */
export const nodeHttpRpcCallSchema = z
  .object({
    v: z.literal(NODE_PROTOCOL_VERSION),
    id: z.string().min(1).max(128).optional(),
    method: z.enum(NODE_RPC_METHODS),
    params: z.record(z.unknown()).default({}),
    correlation_id: z.string().max(128).optional(),
  })
  .strict();
export type NodeHttpRpcCall = z.infer<typeof nodeHttpRpcCallSchema>;

/** 节点配对 poll 请求头名（仅用于首次配对结果轮询与一次性设备令牌领取）。 */
export const NODE_PAIR_POLL_TOKEN_HEADER = "x-nexuscore-pair-poll-token" as const;

/** 文件与终端 RPC 参数契约（阶段 2/3 远端工作台真实接口）。 */
export const NODE_FILE_UPLOAD_CHUNK_BYTES = 256 * 1024;
export const NODE_FILE_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;

export const filesListParamsSchema = z
  .object({
    path: z.string().max(1024).default(""),
  })
  .strict();

export const filesReadParamsSchema = z
  .object({
    path: z.string().min(1).max(1024),
    max_bytes: z.number().int().min(1).max(512 * 1024).default(256 * 1024),
  })
  .strict();

export const filesMkdirParamsSchema = z
  .object({
    path: z.string().min(1).max(1024),
  })
  .strict();

export const filesDeleteParamsSchema = z
  .object({
    path: z.string().min(1).max(1024),
  })
  .strict();

export const filesUploadInitParamsSchema = z
  .object({
    file_name: z.string().min(1).max(255),
    target_dir: z.string().max(1024).default(""),
    size_bytes: z.number().int().min(0).max(NODE_FILE_UPLOAD_MAX_BYTES),
    sha256: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(),
  })
  .strict();

export const filesUploadChunkParamsSchema = z
  .object({
    upload_id: z.string().min(1).max(128),
    offset: z.number().int().min(0),
    data_base64: z.string().max(Math.ceil((NODE_FILE_UPLOAD_CHUNK_BYTES * 4 * 4) / 3) + 16),
  })
  .strict();

export const filesUploadFinishParamsSchema = z
  .object({
    upload_id: z.string().min(1).max(128),
    sha256: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(),
  })
  .strict();

export const filesUploadCancelParamsSchema = z
  .object({
    upload_id: z.string().min(1).max(128),
  })
  .strict();

export const TERMINAL_PERMISSION_PRESETS = ["read_only", "workspace", "ask", "full_access"] as const;
export type TerminalPermissionPreset = (typeof TERMINAL_PERMISSION_PRESETS)[number];

export const terminalExecParamsSchema = z
  .object({
    command: z.string().min(1).max(4096),
    cwd: z.string().max(1024).default(""),
    timeout_ms: z.number().int().min(1000).max(60_000).default(15_000),
    permission_preset: z.enum(TERMINAL_PERMISSION_PRESETS).default("workspace"),
  })
  .strict();

/** 计算指数退避重连延迟（纯函数，两端可复用同口径）。 */
export function computeReconnectDelayMs(
  attempt: number,
  policy: ReconnectPolicy = DEFAULT_RECONNECT_POLICY,
  randomValue = 0.5,
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const raw = Math.min(
    policy.max_delay_ms,
    policy.initial_delay_ms * Math.pow(policy.backoff_multiplier, safeAttempt),
  );
  const clampedRandom = Math.min(1, Math.max(0, randomValue));
  const jitterFactor = 1 + (clampedRandom * 2 - 1) * policy.jitter_ratio;
  return Math.max(policy.initial_delay_ms, Math.round(Math.min(policy.max_delay_ms, raw * jitterFactor)));
}
