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
import { ERROR_CODES } from "@nexuscore/contracts";
import type { Store } from "./db.js";
import { HttpError } from "./errors.js";
import type { TurnCredential } from "./tool-bridge/types.js";
import { loc } from "@nexuscore/contracts";

/**
 * 请求身份。tool 只能碰工具端点，session（nxs_）在 HTTP 面什么都碰不了——
 * 两个都不是「小一号的 owner」。
 */
export type Actor =
  | { kind: "owner"; id: "owner" }
  | { kind: "session"; id: string; credentialId: string; scopes: string[] }
  | { kind: "tool"; id: string; credential: TurnCredential }
  // C4：宿主桥带着服务端签发的 ui-pack 凭据头进来时，身份从 owner
  // 降成这个包。能力以当前索引为准，路由判定查契约里的能力表。
  | { kind: "ui-pack"; id: string; capabilities: string[]; generation: number };

export const SESSION_CREDENTIAL_PREFIX = "nxs_";
/** 会话凭据现在能做的全部事。扩权必须改这里并配负例，别在路由里偷偷放行。 */
export const SESSION_CREDENTIAL_SCOPES = ["memory:tools"] as const;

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

  /**
   * 解析 Authorization 头。认不出来就返回 null，由调用方给 401——
   * 这里绝不把「没凭据」翻译成任何默认身份，那正是 C1 要堵的洞。
   */
  authenticate(authorization: string | undefined): Actor | null {
    if (authorization === undefined || !authorization.startsWith("Bearer ")) return null;
    const token = authorization.slice(7).trim();
    if (token === "") return null;
    if (safeEqual(token, this.ownerToken)) return { kind: "owner", id: "owner" };
    // A8：轮次 capability 先判。桥没接进来时 nxt_ 一律认不出来，不猜。
    const turn = this.turnBridge?.authenticate(token) ?? null;
    if (turn !== null) return { kind: "tool", id: turn.session_id, credential: turn };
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
    let scopes: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.scopes_json);
      if (Array.isArray(parsed)) scopes = parsed.map((item) => String(item));
    } catch {
      scopes = [];
    }
    return { kind: "session", id: row.principal_id, credentialId: row.id, scopes };
  }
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
  if (actor.kind === "ui-pack") return `ui-pack:${actor.id}`;
  return `session:${actor.id}`;
}
