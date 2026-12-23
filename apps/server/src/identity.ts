/**
 * C1 身份地基第一刀：服务端签发的凭据决定你是谁，自报请求头不算数。
 *
 * 现在真正签发的只有每会话凭据（session），外加进程内随机生成的主人令牌
 * （owner，桌面 GUI 经网关使用）。表形和 Actor 类型已经给 reviewer / ui-pack /
 * remote-device 留好位，契约 v2 定工具通道时不用推翻这里——缺的是下发通道，
 * 不是身份模型。
 *
 * 凭据明文只在签发那一次出现，库里只存 sha256 哈希。调用方不得把明文落盘、
 * 进日志、进 argv 或子进程环境。
 *
 * A8 之后下发通道定了（契约 v2 §5）：nxs_ 长效凭据永远不出服务端进程，
 * HTTP 面一律不认它——签发/轮换的机制留着给服务端内部和以后的设备配对，
 * 但拿着 nxs_ 敲 API 只会吃 403。模型手边的只有 nxt_ 轮次 capability
 *（tool-bridge 签发，绑定会话/轮次/实例/归属/工具范围，轮次结束即吊销），
 * 工具端点只认它和主人本人的令牌。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  ERROR_CODES,
  TEAM_IDENTITY_SCOPES_LEAD,
  TEAM_IDENTITY_SCOPES_MEMBER,
  TEAM_IDENTITY_TOKEN_PREFIX,
  type TeamIdentity,
  type TeamMemberRole,
} from "@nexuscore/contracts";
import type { IdentityCredentialRow, Store } from "./db.js";
import { HttpError } from "./errors.js";
import type { TurnCredential } from "./tool-bridge/types.js";
import { loc } from "@nexuscore/contracts";

/**
 * 请求身份。tool 只能碰工具端点，session（nxs_）在 HTTP 面什么都碰不了，
 * team-identity（nxc_tid_）只能向所属团队发消息/查本队身份——
 * 都不是「小一号的 owner」。
 */
export type Actor =
  | { kind: "owner"; id: "owner" }
  | { kind: "session"; id: string; credentialId: string; scopes: string[] }
  | { kind: "tool"; id: string; credential: TurnCredential }
  // C4：宿主桥带着服务端签发的 ui-pack 凭据头进来时，身份从 owner
  // 降成这个包。能力以当前索引为准，路由判定查契约里的能力表。
  | { kind: "ui-pack"; id: string; capabilities: string[]; generation: number }
  // 8.6：NexusCore 自签发的团队身份令牌（lead/member 对外发消息，可审计、不依赖第三方 harness 登录态）。
  | {
      kind: "team-identity";
      id: string;
      teamId: string;
      memberId: string;
      role: TeamMemberRole;
      credentialId: string;
      fingerprint: string;
      scopes: string[];
    }
  // 阶段 1：已批准配对的远端节点设备凭据（nxd_）。只能调用 /api/v1/node-rpc/* 与 /node/ws，
  // 绝不是「小一号的 owner」，更不代表手机操控任务授权。
  | {
      kind: "remote-device";
      id: string; // node_peers.id
      nodeId: string; // node_peers.node_id
      credentialId: string;
      fingerprint: string;
      scopes: string[];
    };

export const SESSION_CREDENTIAL_PREFIX = "nxs_";
/** 会话凭据现在能做的全部事。扩权必须改这里并配负例，别在路由里偷偷放行。 */
export const SESSION_CREDENTIAL_SCOPES = ["memory:tools"] as const;
export const TEAM_IDENTITY_PRINCIPAL_KIND = "team_identity";
export const REMOTE_DEVICE_CREDENTIAL_PREFIX = "nxd_";
export const REMOTE_DEVICE_PRINCIPAL_KIND = "remote_device";

export function teamIdentityPrincipalId(teamId: string, memberId: string): string {
  return `${teamId}:${memberId}`;
}

export function teamIdentityScopesForRole(role: TeamMemberRole): string[] {
  return role === "lead" ? [...TEAM_IDENTITY_SCOPES_LEAD] : [...TEAM_IDENTITY_SCOPES_MEMBER];
}

export function parseCredentialScopes(scopesJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(scopesJson);
    if (Array.isArray(parsed)) return parsed.map((item) => String(item));
  } catch {
    // 坏 JSON 按空权限处理，绝不放宽。
  }
  return [];
}

function teamIdentityView(row: IdentityCredentialRow, teamId: string, memberId: string, role: TeamMemberRole): TeamIdentity {
  return {
    id: row.id,
    team_id: teamId,
    member_id: memberId,
    role,
    issuer: "nexuscore",
    token_source: "nexuscore_team_identity",
    credential_id: row.id,
    scopes: parseCredentialScopes(row.scopes_json),
    fingerprint: row.token_hash.slice(0, 16),
    created_at: row.created_at,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
    last_used_at: row.last_used_at,
  };
}

/** 签发一枚新的 NexusCore 自管团队身份令牌，旧的同成员令牌当场吊销。明文只在返回值里出现一次。 */
export function issueTeamIdentityRecord(
  store: Store,
  teamId: string,
  memberId: string,
  role: TeamMemberRole,
  ts: string,
): { identity: TeamIdentity; token: string } {
  const principalId = teamIdentityPrincipalId(teamId, memberId);
  store.revokeIdentityCredentials(TEAM_IDENTITY_PRINCIPAL_KIND, principalId, ts);
  const token = `${TEAM_IDENTITY_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
  const credentialId = randomUUID();
  const row: IdentityCredentialRow = {
    id: credentialId,
    principal_kind: TEAM_IDENTITY_PRINCIPAL_KIND,
    principal_id: principalId,
    token_hash: hashCredential(token),
    scopes_json: JSON.stringify(teamIdentityScopesForRole(role)),
    created_at: ts,
    expires_at: null,
    revoked_at: null,
    last_used_at: null,
  };
  store.insertIdentityCredential(row);
  return {
    identity: teamIdentityView(row, teamId, memberId, role),
    token,
  };
}

/** 确保成员存在一枚活跃的团队身份凭据（存量团队懒补签，不轮换已有有效凭据）。 */
export function ensureTeamIdentityRecord(
  store: Store,
  teamId: string,
  memberId: string,
  role: TeamMemberRole,
  ts: string,
): TeamIdentity {
  const principalId = teamIdentityPrincipalId(teamId, memberId);
  const active = store
    .listIdentityCredentials(TEAM_IDENTITY_PRINCIPAL_KIND, principalId)
    .filter((r) => r.revoked_at === null && (r.expires_at === null || Date.parse(r.expires_at) > Date.parse(ts)));
  const current = active[active.length - 1];
  if (current !== undefined) {
    const roleScopes = teamIdentityScopesForRole(role);
    const storedScopes = parseCredentialScopes(current.scopes_json);
    const sameScopes =
      storedScopes.length === roleScopes.length &&
      roleScopes.every((s) => storedScopes.includes(s));
    if (sameScopes) return teamIdentityView(current, teamId, memberId, role);
  }
  return issueTeamIdentityRecord(store, teamId, memberId, role, ts).identity;
}

/** 计算团队消息的身份审计摘要，把消息内容和签发凭据绑定在一起。 */
export function computeTeamMessageDigest(input: {
  credentialId: string;
  teamId: string;
  fromMemberId: string;
  kind: string;
  toMemberId: string | null;
  body: string;
  createdAt: string;
}): string {
  const bodyHash = hashCredential(input.body);
  return hashCredential(
    [
      input.credentialId,
      input.teamId,
      input.fromMemberId,
      input.kind,
      input.toMemberId ?? "",
      bodyHash,
      input.createdAt,
    ].join("|"),
  );
}

function hashCredential(credential: string): string {
  return createHash("sha256").update(credential, "utf8").digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export class IdentityService {
  /** A8 工具桥的轮次凭据判定。app 构造完桥之后接进来（桥依赖记忆服务的延迟引用）。 */
  private turnBridge: { authenticate(token: string): TurnCredential | null } | null = null;

  constructor(
    private readonly store: Store,
    private readonly ownerToken: string,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  attachToolBridge(bridge: { authenticate(token: string): TurnCredential | null }): void {
    this.turnBridge = bridge;
  }

  /**
   * 给一个会话签一枚新凭据，旧的当场吊销。
   * 一个会话同时只有一枚活凭据，轮换就是再签一次，不用单独的撤销名单。
   */
  issueSessionCredential(sessionId: string): {
    credentialId: string;
    credential: string;
    scopes: string[];
    expiresAt: string | null;
  } {
    if (this.store.getSession(sessionId) === undefined) {
      throw new HttpError(ERROR_CODES.SESSION_NOT_FOUND, loc("会话不存在", "Session doesn't exist"), loc("检查会话 id", "Check the session id"));
    }
    const ts = this.now();
    this.store.revokeIdentityCredentials("session", sessionId, ts);
    const credential = `${SESSION_CREDENTIAL_PREFIX}${randomBytes(32).toString("hex")}`;
    const credentialId = randomUUID();
    this.store.insertIdentityCredential({
      id: credentialId,
      principal_kind: "session",
      principal_id: sessionId,
      token_hash: hashCredential(credential),
      scopes_json: JSON.stringify([...SESSION_CREDENTIAL_SCOPES]),
      created_at: ts,
      expires_at: null,
      revoked_at: null,
      last_used_at: null,
    });
    return {
      credentialId,
      credential,
      scopes: [...SESSION_CREDENTIAL_SCOPES],
      expiresAt: null,
    };
  }

  revokeSessionCredentials(sessionId: string): number {
    return this.store.revokeIdentityCredentials("session", sessionId, this.now());
  }

  issueTeamIdentity(teamId: string, memberId: string, role: TeamMemberRole): { identity: TeamIdentity; token: string } {
    const member = this.store.getTeamMember(memberId);
    if (member === undefined || member.team_id !== teamId) {
      throw new HttpError(ERROR_CODES.TEAM_MEMBER_NOT_FOUND, loc("成员不存在", "Member doesn't exist"), loc("检查 team_id 与 member_id", "Check team_id and member_id"));
    }
    return issueTeamIdentityRecord(this.store, teamId, memberId, role, this.now());
  }

  ensureTeamIdentity(teamId: string, memberId: string, role: TeamMemberRole): TeamIdentity {
    return ensureTeamIdentityRecord(this.store, teamId, memberId, role, this.now());
  }

  revokeTeamIdentity(teamId: string, memberId: string): number {
    return this.store.revokeIdentityCredentials(TEAM_IDENTITY_PRINCIPAL_KIND, teamIdentityPrincipalId(teamId, memberId), this.now());
  }

  revokeAllTeamIdentities(teamId: string): number {
    const ts = this.now();
    let count = 0;
    for (const member of this.store.listTeamMembers(teamId)) {
      count += this.store.revokeIdentityCredentials(TEAM_IDENTITY_PRINCIPAL_KIND, teamIdentityPrincipalId(teamId, member.id), ts);
    }
    return count;
  }

  listTeamIdentities(teamId: string): TeamIdentity[] {
    const members = this.store.listTeamMembers(teamId);
    const out: TeamIdentity[] = [];
    for (const member of members) {
      const role = (member.role === "lead" ? "lead" : "member") as TeamMemberRole;
      const rows = this.store.listIdentityCredentials(TEAM_IDENTITY_PRINCIPAL_KIND, teamIdentityPrincipalId(teamId, member.id));
      for (const row of rows) {
        out.push(teamIdentityView(row, teamId, member.id, role));
      }
    }
    return out;
  }

  /**
   * 阶段 1：为已配对设备签发一枚新的 nxd_ 凭据，同设备旧凭据当场吊销。
   * 明文只在返回值中出现一次；库里只存 sha256 哈希。
   */
  issueRemoteDeviceCredential(peerId: string, scopes: string[]): {
    credentialId: string;
    token: string;
    fingerprint: string;
    scopes: string[];
  } {
    const ts = this.now();
    this.store.revokeIdentityCredentials(REMOTE_DEVICE_PRINCIPAL_KIND, peerId, ts);
    const token = `${REMOTE_DEVICE_CREDENTIAL_PREFIX}${randomBytes(32).toString("hex")}`;
    const tokenHash = hashCredential(token);
    const credentialId = randomUUID();
    const dedupedScopes = [...new Set(scopes)];
    this.store.insertIdentityCredential({
      id: credentialId,
      principal_kind: REMOTE_DEVICE_PRINCIPAL_KIND,
      principal_id: peerId,
      token_hash: tokenHash,
      scopes_json: JSON.stringify(dedupedScopes),
      created_at: ts,
      expires_at: null,
      revoked_at: null,
      last_used_at: null,
    });
    return {
      credentialId,
      token,
      fingerprint: tokenHash.slice(0, 16),
      scopes: dedupedScopes,
    };
  }

  revokeRemoteDeviceCredentials(peerId: string): number {
    return this.store.revokeIdentityCredentials(REMOTE_DEVICE_PRINCIPAL_KIND, peerId, this.now());
  }

  /**
   * 解析 Authorization 头。认不出来就返回 null，由调用方给 401——
   * 这里绝不把「没凭据」翻译成任何默认身份，那正是 C1 要堵的洞。
   */
  authenticate(authorization: string | undefined): Actor | null {
    if (authorization === undefined || !authorization.startsWith("Bearer ")) return null;
    const token = authorization.slice(7).trim();
    if (token === "") return null;
    if (this.ownerToken !== "" && safeEqual(token, this.ownerToken)) return { kind: "owner", id: "owner" };
    // A8：轮次 capability 先判。桥没接进来时 nxt_ 一律认不出来，不猜。
    const turn = this.turnBridge?.authenticate(token) ?? null;
    if (turn !== null) return { kind: "tool", id: turn.session_id, credential: turn };
    if (token.startsWith(REMOTE_DEVICE_CREDENTIAL_PREFIX)) {
      const row = this.store.findIdentityCredentialByHash(hashCredential(token));
      if (row === undefined || row.principal_kind !== REMOTE_DEVICE_PRINCIPAL_KIND) return null;
      if (row.revoked_at !== null) return null;
      if (row.expires_at !== null && Date.parse(row.expires_at) <= Date.parse(this.now())) return null;
      // 实时复核 node_peers 信任态：撤销信任后哪怕缓存未更新也立即拒绝。
      const peer = this.store.db
        .prepare("SELECT id, node_id, trust_status, credential_id FROM node_peers WHERE id = ?")
        .get(row.principal_id) as
        | { id: string; node_id: string; trust_status: string; credential_id: string | null }
        | undefined;
      if (peer === undefined || peer.trust_status !== "approved" || peer.credential_id !== row.id) {
        return null;
      }
      this.store.touchIdentityCredential(row.id, this.now());
      return {
        kind: "remote-device",
        id: peer.id,
        nodeId: peer.node_id,
        credentialId: row.id,
        fingerprint: row.token_hash.slice(0, 16),
        scopes: parseCredentialScopes(row.scopes_json),
      };
    }
    if (token.startsWith(TEAM_IDENTITY_TOKEN_PREFIX)) {
      const row = this.store.findIdentityCredentialByHash(hashCredential(token));
      if (row === undefined || row.principal_kind !== TEAM_IDENTITY_PRINCIPAL_KIND) return null;
      if (row.revoked_at !== null) return null;
      if (row.expires_at !== null && Date.parse(row.expires_at) <= Date.parse(this.now())) return null;
      const sep = row.principal_id.indexOf(":");
      if (sep <= 0) return null;
      const teamId = row.principal_id.slice(0, sep);
      const memberId = row.principal_id.slice(sep + 1);
      const team = this.store.getTeam(teamId);
      const member = this.store.getTeamMember(memberId);
      if (team === undefined || team.status === "archived" || team.status === "completed") return null;
      if (member === undefined || member.team_id !== teamId || member.removed_at !== null) return null;
      this.store.touchIdentityCredential(row.id, this.now());
      const role = (member.role === "lead" ? "lead" : "member") as TeamMemberRole;
      const roleScopeSet = new Set(teamIdentityScopesForRole(role));
      return {
        kind: "team-identity",
        id: memberId,
        teamId,
        memberId,
        role,
        credentialId: row.id,
        fingerprint: row.token_hash.slice(0, 16),
        scopes: parseCredentialScopes(row.scopes_json).filter((scope) => roleScopeSet.has(scope)),
      };
    }
    if (!token.startsWith(SESSION_CREDENTIAL_PREFIX)) return null;

    const row = this.store.findIdentityCredentialByHash(hashCredential(token));
    if (row === undefined || row.principal_kind !== "session") return null;
    if (row.revoked_at !== null) return null;
    if (row.expires_at !== null && Date.parse(row.expires_at) <= Date.parse(this.now())) {
      return null;
    }
    // 会话已经删了，凭据就算没吊销也不能再用。
    if (this.store.getSession(row.principal_id) === undefined) return null;
    this.store.touchIdentityCredential(row.id, this.now());
    const scopes = parseCredentialScopes(row.scopes_json);
    return { kind: "session", id: row.principal_id, credentialId: row.id, scopes };
  }
}

/** 8.6：团队身份令牌只允许向所属团队发消息、查看所属团队的身份元数据，绝不能碰其他团队或主人面 API。 */
export function teamIdentityActorMayAccess(actor: Actor, method: string, pathname: string): boolean {
  if (actor.kind !== "team-identity") return false;
  if (method === "POST" && pathname === `/api/v1/teams/${actor.teamId}/messages`) return true;
  if (method === "GET" && pathname === `/api/v1/teams/${actor.teamId}/identity`) return true;
  return false;
}

/**
 * 阶段 1：远端设备凭据（nxd_）仅允许访问节点协议 RPC 入口（/api/v1/node-rpc/*），
 * 绝不能访问任何主人面 API（会话管理、审批决定、备份、安全审计、手机操控管理接口等）。
 */
export function remoteDeviceActorMayAccess(actor: Actor, method: string, pathname: string): boolean {
  if (actor.kind !== "remote-device") return false;
  if (method === "POST" && (pathname === "/api/v1/node-rpc/hello" || pathname === "/api/v1/node-rpc/call")) {
    return true;
  }
  if (method === "GET" && pathname === "/api/v1/node-rpc/events") {
    return true;
  }
  return false;
}

/**
 * nxs_ 长效会话凭据在 HTTP 面能进的路径：没有。A8 之前它能调记忆工具，
 * 那是工具桥没建时的过渡；桥建好之后长效凭据就不该再出现在服务端
 * 进程之外，认出它只是为了回一句像样的 403，而不是放行。
 */
export function sessionActorMayAccess(_actor: Actor, _pathname: string): boolean {
  return false;
}

/**
 * 轮次 capability 能进的路径：只有工具端点。主人面 API（决策审批、备份、
 * 事件、会话管理、预算）它一个都碰不了——智能体不能自批增额（S4-11/12）
 * 靠的不是业务层自觉，是鉴权钩子这一道加桥上根本没有批准工具。
 */
export function toolActorMayAccess(actor: Actor, pathname: string): boolean {
  if (actor.kind !== "tool") return false;
  return /^\/api\/v1\/memory\/tools\/[a-z0-9_.]+$/.test(pathname);
}

/** 审计和 responded_by 里写的真实身份串。 */
export function actorLabel(actor: Actor): string {
  if (actor.kind === "owner") return "owner";
  if (actor.kind === "tool") return `tool:${actor.credential.session_id}:${actor.credential.turn_id}`;
  if (actor.kind === "team-identity") return `team-identity:${actor.teamId}:${actor.memberId}`;
  if (actor.kind === "remote-device") return `remote-device:${actor.id}`;
  if (actor.kind === "ui-pack") return `ui-pack:${actor.id}`;
  return `session:${actor.id}`;
}
