/**
 * C1 身份地基第一刀：服务端签发的凭据决定你是谁，自报请求头不算数。
 *
 * 现在真正签发的只有每会话凭据（session），外加进程内随机生成的主人令牌
 * （owner，桌面 GUI 经网关使用）。表形和 Actor 类型已经给 reviewer / ui-pack /
 * remote-device 留好位，契约 v2 定工具通道时不用推翻这里——缺的是下发通道，
 * 不是身份模型。
 *
 * 凭据明文只在签发那一次出现，库里只存 sha256 哈希。调用方不得把明文落盘、
 * 进日志、进 argv 或子进程环境；给子进程的受控下发（stdin/管道）归契约 v2。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { ERROR_CODES } from "@nexuscore/contracts";
import type { Store } from "./db.js";
import { HttpError } from "./errors.js";

/** 请求身份。session 只能碰记忆工具，其余 API 一律 403——它不是「小一号的 owner」。 */
export type Actor =
  | { kind: "owner"; id: "owner" }
  | { kind: "session"; id: string; credentialId: string; scopes: string[] };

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
  constructor(
    private readonly store: Store,
    private readonly ownerToken: string,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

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
      throw new HttpError(ERROR_CODES.SESSION_NOT_FOUND, "会话不存在", "检查会话 id");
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
 * 会话凭据能进的路径：只有记忆工具，而且凭据真得带 memory:tools 这个 scope。
 * 两道都查，免得以后签出别的 scope 的会话凭据时，光靠路径就把它放进来。
 */
export function sessionActorMayAccess(actor: Actor, pathname: string): boolean {
  if (actor.kind !== "session") return false;
  return actor.scopes.includes("memory:tools") && /^\/api\/v1\/memory\/tools\/[a-z0-9_.]+$/.test(pathname);
}

/** 审计和 responded_by 里写的真实身份串。 */
export function actorLabel(actor: Actor): string {
  return actor.kind === "owner" ? "owner" : `session:${actor.id}`;
}
