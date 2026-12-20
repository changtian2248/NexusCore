/**
 * CT3 NexusMemory 服务层：作用域/授权、条目读写（幂等 + CAS）、索引与 Markdown 视图、
 * 搜索、遗忘（archive/delete + 防复活）、规则提案、统一工具分发、敏感筛查与访问审计。
 *
 * 设计依据：`docs/CT3_SPEC.md` §1/§3/§4/§5。唯一权威源是 SQLite（`MemoryStore`），
 * `views/` 下的 Markdown 只是可重建视图。
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ERROR_CODES,
  MEMORY_ACCESS_ACTIONS,
  MEMORY_ACCESS_RESULTS,
  MEMORY_TOOL_NEEDS,
  createMemoryScopeBodySchema,
  forgetEntryBodySchema,
  grantMemoryScopeBodySchema,
  memoryAccessEventSchema,
  // CT5：记忆导出/导入、规则提案处置、会话记忆设置契约（D-046）。
  memoryExportSchema,
  memoryImportBodySchema,
  memoryImportResponseSchema,
  memoryIndexSchema,
  memoryRuleProposalSchema,
  memoryScopeGrantSchema,
  memoryScopeSchema,
  memorySearchQuerySchema,
  memorySearchResultSchema,
  memoryToolForgetInputSchema,
  memoryToolIndexInputSchema,
  memoryToolProposeRuleInputSchema,
  memoryToolReadInputSchema,
  memoryToolSearchInputSchema,
  memoryToolUpsertInputSchema,
  memoryTombstoneSchema,
  nxmCreateMemoryEntryBodySchema,
  nxmEntrySchema,
  nxmExperienceSchema,
  nxmRevisionSchema,
  patchSessionMemorySettingsBodySchema,
  sessionMemoryAccess,
  respondMemoryRuleProposalBodySchema,
  sessionMemorySettingsSchema,
  updateMemoryEntryBodySchema,
  type CreateMemoryScopeBody,
  type ForgetEntryBody,
  type GrantMemoryScopeBody,
  type MemoryAccessEvent,
  type MemoryExport,
  type MemoryForgetResult,
  type MemoryImportBody,
  type MemoryImportResponse,
  type MemoryIndex,
  type MemoryRuleProposal,
  type MemoryScope,
  type MemoryScopeAccessPolicy,
  type MemoryScopeGrant,
  type MemoryScopeKind,
  type MemorySearchQuery,
  type MemorySearchResult,
  type MemoryTombstone,
  type MemoryToolProposeRuleInput,
  type NxmCreateMemoryEntryBody,
  type NxmEntry,
  type NxmExperience,
  type NxmRevision,
  type PatchSessionMemorySettingsBody,
  type RespondMemoryRuleProposalBody,
  type SessionMemoryMode,
  type MemoryToolStructuredResult,
  type SessionMemoryBinding,
  type SessionMemorySettings,
  type TrustedMemoryIdentity,
  type UpdateMemoryEntryBody,
  type UpsertEntryResult,
} from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import {
  MemoryStore,
  type MemoryAccessEventRow,
  type MemoryEntryRow,
  type MemoryRevisionRow,
  type MemoryRulesProposalRow,
  type MemoryScopeGrantRow,
  type MemoryScopeRow,
  type MemoryTombstoneRow,
} from "./store.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";

/** 访问者（服务端强制身份）。 */
export type MemoryActor =
  | { kind: "owner" }
  | { kind: "session"; id: string }
  | { kind: "agent"; id: string; missionId?: string }
  | { kind: "reviewer"; id: string };

/** 审计动作。 */
export type MemoryAccessAction = (typeof MEMORY_ACCESS_ACTIONS)[number];
/** 审计结果。 */
export type MemoryAccessResult = (typeof MEMORY_ACCESS_RESULTS)[number];

/** 服务构造选项。 */
export interface MemoryServiceOptions {
  dataDir: string;
  store?: MemoryStore;
  now?: () => string;
  newId?: () => string;
  defaultIndexMaxTokens?: number;
}

/** 默认索引预算（token 粗估）。 */
const DEFAULT_INDEX_MAX_TOKENS = 1500;
/** 索引字符硬上限（25KB 兼容）与行上限。 */
const INDEX_MAX_CHARS = 25000;
const INDEX_MAX_LINES = 200;
/** 审计 detail 最大长度（不写正文）。 */
const DETAIL_MAX = 200;

/**
 * C9/C8：每个记忆工具要哪种许可。许可表在契约里（MEMORY_TOOL_NEEDS），
 * 模板和工具桥读的是同一份；这里只补审计动作名。
 */
const TOOL_MEMORY_NEED: Record<string, { need: "read" | "write" | "forget"; action: MemoryAccessAction }> =
  Object.fromEntries(
    Object.entries(MEMORY_TOOL_NEEDS).map(([tool, need]) => [
      tool,
      { need, action: tool.slice("nexus_memory.".length) as MemoryAccessAction },
    ]),
  );

/** 索引分组顺序（优先级）。 */
const INDEX_TYPE_ORDER = ["user", "project", "feedback", "reference"] as const;

/** 敏感/凭据模式（不使用 /g，避免 lastIndex 状态）。 */
const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/,
  /Bearer\s+\S+/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /(?:api[_-]?key|password|passwd|secret|token)\s*[:=]\s*\S{6,}/i,
  /ghp_[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];

/** 单个文本是否命中敏感模式。 */
export function containsSensitiveContent(text: string): boolean {
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(text));
}

/** 任一字段命中即视为敏感。 */
function scanSensitive(fields: readonly string[]): boolean {
  return fields.some((field) => containsSensitiveContent(field));
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseJsonArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map((item) => String(item));
    return [];
  } catch {
    return [];
  }
}

/** 解析 experience_json：缺失/空串为 null；坏数据抛错暴露而非静默吞掉。 */
function parseExperience(raw: string | null | undefined): NxmExperience | null {
  if (raw === null || raw === undefined || raw === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("记忆条目 experience_json 不是合法 JSON");
  }
  return nxmExperienceSchema.nullable().parse(parsed);
}

function clampTokens(maxTokens: number): number {
  if (!Number.isFinite(maxTokens)) return DEFAULT_INDEX_MAX_TOKENS;
  return Math.min(8000, Math.max(100, Math.trunc(maxTokens)));
}

export class MemoryService {
  /** 底层存储（唯一权威源）。 */
  readonly store: MemoryStore;

  private readonly memoryDir: string;
  private readonly viewsDir: string;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly defaultIndexMaxTokens: number;
  private tmpSeq = 0;
  /** C7 作用域绑定器（app 接线时注入；纯服务层测试没它就只认已有 grant）。 */
  private sessionBinder: ((sessionId: string) => SessionMemoryBinding | null) | null = null;

  constructor(options: MemoryServiceOptions) {
    this.store = options.store ?? new MemoryStore(options.dataDir);
    this.memoryDir = join(options.dataDir, "memory");
    this.viewsDir = join(this.memoryDir, "views");
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
    this.defaultIndexMaxTokens = clampTokens(options.defaultIndexMaxTokens ?? DEFAULT_INDEX_MAX_TOKENS);
    mkdirSync(this.viewsDir, { recursive: true });
    this.ensureSeed();
  }

  /**
   * C7：接上作用域绑定器。之后每次会话身份的记忆访问都先对账再判定，
   * 所以新会话零手工授权就有作用域，成员关系变了也不用谁记得去收钥匙。
   */
  setSessionScopeBinder(binder: (sessionId: string) => SessionMemoryBinding | null): void {
    this.sessionBinder = binder;
  }

  /** 一个会话当前的自动绑定（对账后）；没接绑定器或会话不存在为 null。 */
  bindingForSession(sessionId: string): SessionMemoryBinding | null {
    return this.sessionBinder?.(sessionId) ?? null;
  }

  /** 关闭底层存储。 */
  close(): void {
    this.store.close();
  }

  // ---------- 基础 ----------

  private ensureSeed(): void {
    if (this.store.getMemoryScope("scope_user_default") !== undefined) return;
    const ts = this.now();
    this.store.insertMemoryScope({
      id: "scope_user_default",
      kind: "user",
      owner: "owner",
      name: "用户",
      // C7：种子作用域和别的作用域一样认 grant；grant 由绑定器对账时发。
      access_policy: "granted",
      created_at: ts,
      updated_at: ts,
    });
  }

  /** 访问者身份描述。 */
  actorInfo(actor: MemoryActor): { kind: "owner" | "session" | "agent" | "reviewer"; id: string; label: string } {
    switch (actor.kind) {
      case "owner":
        return { kind: "owner", id: "owner", label: "owner" };
      case "session":
        return { kind: "session", id: actor.id, label: `session:${actor.id}` };
      case "agent":
        return { kind: "agent", id: actor.id, label: `agent:${actor.id}` };
      case "reviewer":
        return { kind: "reviewer", id: actor.id, label: `reviewer:${actor.id}` };
    }
  }

  /** 写访问审计（detail 仅原因码，不写正文/密钥）。 */
  recordAccess(
    actor: MemoryActor,
    action: MemoryAccessAction,
    scopeId: string | null,
    entryId: string | null,
    result: MemoryAccessResult,
    detail: string | null = null,
  ): void {
    const info = this.actorInfo(actor);
    const row: MemoryAccessEventRow = {
      id: this.newId(),
      actor_kind: info.kind,
      actor_id: info.id,
      action,
      scope_id: scopeId,
      entry_id: entryId,
      result,
      detail: detail === null ? null : detail.slice(0, DETAIL_MAX),
      created_at: this.now(),
    };
    this.store.insertMemoryAccessEvent(row);
  }

  // ---------- 视图 ----------

  scopeView(row: MemoryScopeRow): MemoryScope {
    return memoryScopeSchema.parse({
      id: row.id,
      kind: row.kind,
      owner: row.owner,
      // 种子作用域的名字是文案，不是用户数据；改过名就原样给。
      name: row.id === "scope_user_default" && row.name === "用户"
        ? localized(loc("用户", "User"))
        : row.name,
      access_policy: row.access_policy,
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
  }

  entryView(row: MemoryEntryRow): NxmEntry {
    return nxmEntrySchema.parse({
      id: row.id,
      scope_id: row.scope_id,
      type: row.type,
      title: row.title,
      summary: row.summary,
      body_md: row.body_md,
      status: row.status,
      revision: Number(row.revision),
      tags: parseJsonArray(row.tags_json),
      source_refs: parseJsonArray(row.source_refs_json),
      confidence: row.confidence ?? null,
      verified_at: row.verified_at ?? null,
      expires_at: row.expires_at ?? null,
      experience: parseExperience(row.experience_json),
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
  }

  revisionView(row: MemoryRevisionRow): NxmRevision {
    return nxmRevisionSchema.parse({
      id: row.id,
      entry_id: row.entry_id,
      revision: Number(row.revision),
      change_reason: row.change_reason,
      changed_by: row.changed_by,
      content_hash: row.content_hash,
      created_at: row.created_at,
    });
  }

  grantView(row: MemoryScopeGrantRow): MemoryScopeGrant {
    return memoryScopeGrantSchema.parse({
      id: row.id,
      scope_id: row.scope_id,
      principal_kind: row.principal_kind,
      principal_id: row.principal_id,
      can_read: Number(row.can_read) === 1,
      can_write: Number(row.can_write) === 1,
      can_forget: Number(row.can_forget) === 1,
      origin: (row.origin ?? "explicit") as "auto" | "explicit",
      created_at: row.created_at,
    });
  }

  /** 墓碑视图：只输出契约字段，不含内部 idempotency_key。 */
  tombstoneView(row: MemoryTombstoneRow): MemoryTombstone {
    return memoryTombstoneSchema.parse({
      id: row.id,
      scope_id: row.scope_id,
      entry_id: row.entry_id,
      entry_revision: Number(row.entry_revision),
      reason: row.reason,
      created_at: row.created_at,
    });
  }

  accessEventView(row: MemoryAccessEventRow): MemoryAccessEvent {
    return memoryAccessEventSchema.parse({
      id: row.id,
      actor_kind: row.actor_kind,
      actor_id: row.actor_id,
      action: row.action,
      scope_id: row.scope_id,
      entry_id: row.entry_id,
      result: row.result,
      detail: row.detail,
      created_at: row.created_at,
    });
  }

  proposalView(row: MemoryRulesProposalRow): MemoryRuleProposal {
    return memoryRuleProposalSchema.parse({
      id: row.id,
      scope_id: row.scope_id,
      title: row.title,
      rationale: row.rationale,
      proposed_rule: row.proposed_rule,
      source_entry_ids: parseJsonArray(row.source_entry_ids_json),
      status: row.status,
      created_at: row.created_at,
    });
  }

  // ---------- 授权 ----------

  /** 服务端强制的访问判定。 */
  authorize(
    actor: MemoryActor,
    scopeId: string,
    need: "read" | "write" | "forget",
    action: MemoryAccessAction,
  ): MemoryScopeRow {
    // C7：会话身份先对账绑定再谈别的。不存在的会话、内部会话（提取/
    // 整理/审查员）当场拒绝，连作用域存不存在都不告诉它——模型拿着
    // 自报的 scope_id 逐个试，试出来的只能是同一句拒绝。
    if (actor.kind === "session" && this.sessionBinder !== null) {
      const binding = this.sessionBinder(actor.id);
      if (binding === null) {
        this.recordAccess(actor, action, scopeId, null, "denied", "unknown_session");
        throw new HttpError(ERROR_CODES.MEMORY_ACCESS_DENIED, loc("会话身份不认识，记忆访问被拒绝", "Unrecognized session identity; memory access was refused"));
      }
      if (binding.kind === "internal") {
        this.recordAccess(actor, action, scopeId, null, "denied", "internal_no_memory");
        throw new HttpError(
          ERROR_CODES.MEMORY_ACCESS_DENIED,
          loc("内部会话（提取/整理/审查）没有记忆作用域", "Internal sessions (extraction, consolidation, review) have no memory scope"),
          loc("它要的上下文由服务端提供，不许自己去捞长期记忆", "The service provides the context they need; they don't get to fish through long-term memory themselves"),
        );
      }
    }
    const scope = this.store.getMemoryScope(scopeId);
    if (scope === undefined) {
      if (actor.kind === "session") {
        // 和「存在但没绑上」给同一句拒绝，免得 404/403 变成探针。
        this.recordAccess(actor, action, scopeId, null, "denied", "no_grant");
        throw new HttpError(ERROR_CODES.MEMORY_ACCESS_DENIED, loc("无该记忆作用域的访问授权", "No access grant for that memory scope"));
      }
      this.recordAccess(actor, action, scopeId, null, "not_found", "scope_not_found");
      throw new HttpError(ERROR_CODES.MEMORY_SCOPE_NOT_FOUND, loc(`记忆作用域不存在: ${scopeId}`, `Memory scope doesn't exist: ${scopeId}`));
    }
    if (actor.kind === "reviewer") {
      this.recordAccess(actor, action, scopeId, null, "denied", "reviewer_no_memory");
      throw new HttpError(
        ERROR_CODES.MEMORY_ACCESS_DENIED,
        loc("审查员不可访问记忆", "Reviewers can't access memory"),
        loc("独立审查为零记忆隔离", "Independent review runs with zero-memory isolation"),
      );
    }
    if (actor.kind === "owner") return scope;
    // C9 服务端强制：会话设置每次现查，注入时没给工具不算数——拿到通道也读不了/写不进。
    if (actor.kind === "session") this.assertSessionMemoryAllowed(actor.id, need, action, scopeId);
    if (scope.access_policy === "owner_only") {
      this.recordAccess(actor, action, scopeId, null, "denied", "owner_only");
      throw new HttpError(ERROR_CODES.MEMORY_ACCESS_DENIED, loc("无该记忆作用域的访问授权", "No access grant for that memory scope"), loc("仅所有者可访问该作用域", "Only the owner can access that scope"));
    }
    const grant = this.store.getScopeGrant(scopeId, actor.kind, actor.id);
    const allowed =
      need === "read" ? grant?.can_read : need === "write" ? grant?.can_write : grant?.can_forget;
    if (allowed !== 1) {
      this.recordAccess(actor, action, scopeId, null, "denied", "no_grant");
      throw new HttpError(ERROR_CODES.MEMORY_ACCESS_DENIED, loc("无该记忆作用域的访问授权", "No access grant for that memory scope"));
    }
    return scope;
  }

  /**
   * C9：按会话当前记忆设置判定一次访问。每次都现查设置表——用户刚关掉记忆，
   * 已经在跑的会话下一回调用就被拒，不等重启、不靠注入文案自觉。
   */
  assertSessionMemoryAllowed(
    sessionId: string,
    need: "read" | "write" | "forget",
    action: MemoryAccessAction,
    scopeId: string | null = null,
  ): SessionMemoryMode {
    const settings = this.getSessionMemorySettings(sessionId);
    const access = sessionMemoryAccess(settings.mode);
    if (access[need]) return settings.mode;
    this.recordAccess(
      { kind: "session", id: sessionId },
      action,
      scopeId,
      null,
      "denied",
      `session_memory_${settings.mode}`,
    );
    const what = localized(need === "read" ? loc("读取", "reading") : need === "write" ? loc("写入", "writing") : loc("遗忘", "forgetting"));
    throw new HttpError(
      ERROR_CODES.MEMORY_ACCESS_DENIED,
      loc(`本会话记忆模式（${settings.mode}）不允许${what}记忆`, `This session's memory mode (${settings.mode}) doesn't allow ${what} memory`),
      settings.mode === "no_read" && need === "forget"
        ? loc("不读取的会话看不见条目，不能盲删；先恢复默认模式再遗忘", "A session that doesn't read can't see entries, so it can't delete blind. Restore the default mode first, then forget")
        : loc("这是用户在会话记忆条里选的模式，模型改不了；需要时请用户自己切换", "This is the mode you picked in the session memory strip, and the model can't change it. Switch it yourself when you need to"),
      { session_memory_mode: settings.mode, need },
    );
  }

  /** C9：自动提取是否允许——mode 和 extract_enabled 两个都看，关任何一个都不提取。 */
  sessionExtractionAllowed(sessionId: string): boolean {
    const settings = this.getSessionMemorySettings(sessionId);
    return sessionMemoryAccess(settings.mode).write && settings.extract_enabled;
  }

  /** C9：默认不进备份的会话（私有，或记忆模式不是 default）。 */
  backupExcludedSessionIds(): Set<string> {
    const out = new Set<string>();
    for (const row of this.store.listSessionMemorySettings()) {
      if (Number(row.private ?? 0) === 1 || row.mode !== "default") out.add(row.session_id);
    }
    return out;
  }

  // ---------- 作用域与授权管理 ----------

  listScopes(actor: MemoryActor): MemoryScope[] {
    if (actor.kind === "reviewer") {
      this.recordAccess(actor, "manage", null, null, "denied", "reviewer_no_memory");
      throw new HttpError(ERROR_CODES.MEMORY_ACCESS_DENIED, loc("审查员不可访问记忆", "Reviewers can't access memory"), loc("独立审查为零记忆隔离", "Independent review runs with zero-memory isolation"));
    }
    if (actor.kind === "session" && this.sessionBinder !== null) {
      const binding = this.sessionBinder(actor.id);
      if (binding === null || binding.kind === "internal") return [];
    }
    const all = this.store.listMemoryScopes();
    if (actor.kind === "owner") return all.map((row) => this.scopeView(row));
    return all
      .filter(
        (row) =>
          row.access_policy !== "owner_only" &&
          this.store.getScopeGrant(row.id, actor.kind, actor.id) !== undefined,
      )
      .map((row) => this.scopeView(row));
  }

  createScope(actor: MemoryActor, rawBody: CreateMemoryScopeBody): MemoryScope {
    if (actor.kind !== "owner") {
      this.recordAccess(actor, "manage", null, null, "denied", "non_owner");
      throw new HttpError(ERROR_CODES.MEMORY_ACCESS_DENIED, loc("仅所有者可管理记忆作用域", "Only the owner can manage memory scopes"));
    }
    const body = createMemoryScopeBodySchema.parse(rawBody);
    const ts = this.now();
    const row: MemoryScopeRow = {
      id: this.newId(),
      kind: body.kind,
      owner: body.owner,
      name: body.name,
      access_policy: body.access_policy ?? "granted",
      created_at: ts,
      updated_at: ts,
    };
    this.store.insertMemoryScope(row);
    const inserted = this.store.getMemoryScope(row.id);
    return this.scopeView(inserted ?? row);
  }

  /**
   * 按指定 id 幂等确保作用域存在（供系统 provisioning 使用，不要求 actor）：
   * 已存在则直接返回现有作用域（不覆盖 name/access_policy），不存在则校验参数后插入。
   */
  ensureScopeById(
    id: string,
    input: { kind: MemoryScopeKind; owner: string; name: string; access_policy?: MemoryScopeAccessPolicy },
  ): MemoryScope {
    if (!/^[a-z0-9_:-]{1,120}$/.test(id)) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("作用域 id 不合法", "Invalid scope id"),
        loc("仅允许小写字母、数字、下划线、冒号与连字符，长度 1-120", "Only lowercase letters, digits, underscores, colons, and hyphens, 1–120 long"),
      );
    }
    const existing = this.store.getMemoryScope(id);
    if (existing !== undefined) return this.scopeView(existing);
    const parsed = createMemoryScopeBodySchema.safeParse(input);
    if (!parsed.success) {
      const details: Record<string, unknown> = {
        issues: parsed.error.issues.slice(0, 10).map((issue) => ({
          path: issue.path.map((part) => String(part)),
          message: issue.message,
        })),
      };
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("作用域参数不合法", "Invalid scope parameters"), null, details);
    }
    const body = parsed.data;
    const ts = this.now();
    const row: MemoryScopeRow = {
      id,
      kind: body.kind,
      owner: body.owner,
      name: body.name,
      access_policy: body.access_policy ?? "granted",
      created_at: ts,
      updated_at: ts,
    };
    this.store.insertMemoryScope(row);
    const inserted = this.store.getMemoryScope(id);
    return this.scopeView(inserted ?? row);
  }

  /**
   * 用户亲手发的授权（explicit）。跨 scope 共享只走这里，绑定器对账
   * 永不碰它——包括用户亲手改成全拒的那种。
   */
  grantScope(actor: MemoryActor, scopeId: string, rawBody: GrantMemoryScopeBody): MemoryScopeGrant {
    if (actor.kind !== "owner") {
      this.recordAccess(actor, "manage", scopeId, null, "denied", "non_owner");
      throw new HttpError(ERROR_CODES.MEMORY_ACCESS_DENIED, loc("仅所有者可管理记忆授权", "Only the owner can manage memory grants"));
    }
    const body = grantMemoryScopeBodySchema.parse(rawBody);
    const scope = this.store.getMemoryScope(scopeId);
    if (scope === undefined) {
      this.recordAccess(actor, "manage", scopeId, null, "not_found", "scope_not_found");
      throw new HttpError(ERROR_CODES.MEMORY_SCOPE_NOT_FOUND, loc(`记忆作用域不存在: ${scopeId}`, `Memory scope doesn't exist: ${scopeId}`));
    }
    const ts = this.now();
    this.store.upsertScopeGrant({
      id: this.newId(),
      scope_id: scopeId,
      principal_kind: body.principal_kind,
      principal_id: body.principal_id,
      can_read: body.can_read ? 1 : 0,
      can_write: body.can_write ? 1 : 0,
      can_forget: body.can_forget ? 1 : 0,
      origin: "explicit",
      created_at: ts,
    });
    const grant = this.store.getScopeGrant(scopeId, body.principal_kind, body.principal_id);
    if (grant === undefined) {
      throw new HttpError(ERROR_CODES.MEMORY_SCOPE_NOT_FOUND, loc(`记忆授权不存在: ${scopeId}`, `Memory grant doesn't exist: ${scopeId}`));
    }
    return this.grantView(grant);
  }

  /**
   * 服务端自己发的授权（auto），给 provisioning 用。用户亲手改过的行
   * （explicit）不覆盖——和绑定器对账同一条规矩。
   */
  grantScopeAuto(scopeId: string, rawBody: GrantMemoryScopeBody): void {
    const body = grantMemoryScopeBodySchema.parse(rawBody);
    if (this.store.getMemoryScope(scopeId) === undefined) {
      throw new HttpError(ERROR_CODES.MEMORY_SCOPE_NOT_FOUND, loc(`记忆作用域不存在: ${scopeId}`, `Memory scope doesn't exist: ${scopeId}`));
    }
    const row = this.store.getScopeGrant(scopeId, body.principal_kind, body.principal_id);
    if (row !== undefined && (row.origin ?? "explicit") !== "auto") return;
    this.store.upsertScopeGrant({
      id: row?.id ?? this.newId(),
      scope_id: scopeId,
      principal_kind: body.principal_kind,
      principal_id: body.principal_id,
      can_read: body.can_read ? 1 : 0,
      can_write: body.can_write ? 1 : 0,
      can_forget: body.can_forget ? 1 : 0,
      origin: "auto",
      created_at: row?.created_at ?? this.now(),
    });
  }

  /**
   * 用户撤销一条显式共享。auto 授权不许从这里删——它归绑定器对账，
   * 删了下一轮还会回来；真不想让这个会话碰某个作用域，就亲手发一条
   * 全拒的 explicit，绑定器会让位。
   */
  revokeScopeGrant(
    actor: MemoryActor,
    scopeId: string,
    principalKind: string,
    principalId: string,
  ): { revoked: boolean } {
    if (actor.kind !== "owner") {
      this.recordAccess(actor, "manage", scopeId, null, "denied", "non_owner");
      throw new HttpError(ERROR_CODES.MEMORY_ACCESS_DENIED, loc("仅所有者可管理记忆授权", "Only the owner can manage memory grants"));
    }
    const row = this.store.getScopeGrant(scopeId, principalKind, principalId);
    if (row === undefined) return { revoked: false };
    if ((row.origin ?? "explicit") === "auto") {
      throw new HttpError(
        ERROR_CODES.MEMORY_CONFLICT,
        loc("这是服务端按归属自动绑的授权，撤销了下一轮对账还会回来", "This grant was bound automatically by ownership; revoke it and the next turn's reconciliation brings it back"),
        loc("真要挡住就发一条全拒的显式授权，或者改变归属本身（移出团队/换工作区）", "To really block it, issue an explicit grant that refuses everything, or change the ownership itself (leave the team, switch workspaces)"),
      );
    }
    this.store.deleteScopeGrant(scopeId, principalKind, principalId);
    this.recordAccess(actor, "manage", scopeId, null, "allowed", "revoke_explicit_grant");
    return { revoked: true };
  }

  // ---------- 索引与 Markdown 视图 ----------

  private writeAtomic(file: string, content: string): void {
    this.tmpSeq += 1;
    const tmp = `${file}.tmp-${this.newId()}-${this.tmpSeq}`;
    writeFileSync(tmp, content, "utf8");
    try {
      renameSync(tmp, file);
    } catch {
      try {
        rmSync(file, { force: true });
      } catch {
        // 目标仍被占用时让第二次 rename 抛错。
      }
      renameSync(tmp, file);
    }
  }

  /** 生成索引文本；超预算即截断（DB 不受影响）。 */
  private buildIndexContent(
    scopeRow: MemoryScopeRow,
    activeRows: readonly MemoryEntryRow[],
    maxTokens: number,
  ): { content: string; truncated: boolean; tokenEstimate: number; entryCount: number } {
    const tokens = clampTokens(maxTokens);
    const budgetChars = Math.min(tokens * 4, INDEX_MAX_CHARS);
    const lines: string[] = [];
    let chars = 0;
    let truncated = false;
    const nowTs = this.now();

    const push = (line: string): boolean => {
      const add = line.length + (lines.length > 0 ? 1 : 0);
      if (chars + add > budgetChars || lines.length + 1 > INDEX_MAX_LINES) {
        truncated = true;
        return false;
      }
      lines.push(line);
      chars += add;
      return true;
    };

    let stop = false;
    for (const type of INDEX_TYPE_ORDER) {
      if (stop) break;
      const group = activeRows.filter((row) => row.type === type);
      if (group.length === 0) continue;
      if (!push(`## ${type}`)) break;
      for (const row of group) {
        const expired = row.expires_at !== null && row.expires_at <= nowTs;
        const summary = row.summary.length > 0 ? ` — ${row.summary}` : "";
        const expiredMark = expired ? " [过期?]" : "";
        const line = `- [${row.id.slice(0, 8)}] ${row.title}${summary}${expiredMark}`;
        if (!push(line)) {
          stop = true;
          break;
        }
      }
    }

    // 未知 type（历史数据）单独兜底，避免静默丢失。
    if (!stop) {
      const known = new Set<string>(INDEX_TYPE_ORDER);
      const rest = activeRows.filter((row) => !known.has(row.type));
      for (const row of rest) {
        const line = `- [${row.id.slice(0, 8)}] ${row.title}`;
        if (!push(line)) break;
      }
    }

    void scopeRow;
    const content = lines.join("\n");
    return {
      content,
      truncated,
      tokenEstimate: Math.ceil(content.length / 4),
      entryCount: activeRows.length,
    };
  }

  /** 从 DB 全量重建该 scope 的 Markdown 视图。 */
  rebuildViews(scopeId: string): void {
    const scope = this.store.getMemoryScope(scopeId);
    if (scope === undefined) {
      throw new HttpError(ERROR_CODES.MEMORY_SCOPE_NOT_FOUND, loc(`记忆作用域不存在: ${scopeId}`, `Memory scope doesn't exist: ${scopeId}`));
    }
    const scopeDir = join(this.viewsDir, scopeId);
    const topicsDir = join(scopeDir, "topics");
    rmSync(topicsDir, { recursive: true, force: true });
    mkdirSync(topicsDir, { recursive: true });

    const active = this.store.listMemoryEntries(scopeId, { status: "active" });
    for (const row of active) {
      const tags = parseJsonArray(row.tags_json);
      const refs = parseJsonArray(row.source_refs_json);
      const parts = [
        `# ${row.title}`,
        "",
        `- type: ${row.type}`,
        `- status: ${row.status}`,
        `- revision: ${row.revision}`,
        `- updated_at: ${row.updated_at}`,
        `- tags: ${tags.join(", ")}`,
        "",
        "## Summary",
        "",
        row.summary,
        "",
        "## Body",
        "",
        row.body_md,
        "",
      ];
      if (refs.length > 0) {
        parts.push("## Sources", "");
        for (const ref of refs) parts.push(`- ${ref}`);
        parts.push("");
      }
      this.writeAtomic(join(topicsDir, `${row.id}.md`), parts.join("\n"));
    }

    const index = this.buildIndexContent(scope, active, this.defaultIndexMaxTokens);
    const ts = this.now();
    let memory = `# Memory Index — ${scope.name} (${scope.id})\n\n> generated_at: ${ts}\n\n${index.content}\n`;
    if (index.truncated) {
      memory += `\n> 索引已按预算截断（共 ${index.entryCount} 条），请使用搜索/读取获取其余条目。\n`;
    }
    this.writeAtomic(join(scopeDir, "MEMORY.md"), memory);
  }

  /** 索引（同时刷新该 scope 的视图）。 */
  index(actor: MemoryActor, scopeId: string, options?: { maxTokens?: number }): MemoryIndex {
    const scope = this.authorize(actor, scopeId, "read", "index");
    const active = this.store.listMemoryEntries(scopeId, { status: "active" });
    const maxTokens = options?.maxTokens ?? this.defaultIndexMaxTokens;
    const built = this.buildIndexContent(scope, active, maxTokens);
    this.recordAccess(actor, "index", scopeId, null, "allowed", null);
    this.rebuildViews(scopeId);
    return memoryIndexSchema.parse({
      scope_id: scopeId,
      kind: scope.kind,
      content: built.content,
      truncated: built.truncated,
      token_estimate: built.tokenEstimate,
      entry_count: active.length,
      generated_at: this.now(),
    });
  }

  // ---------- 条目读写 ----------

  private contentHash(type: string, title: string, summary: string, bodyMd: string): string {
    return sha256Hex(JSON.stringify({ type, title, summary, body_md: bodyMd }));
  }

  upsertEntry(actor: MemoryActor, rawBody: NxmCreateMemoryEntryBody): UpsertEntryResult {
    const body = nxmCreateMemoryEntryBodySchema.parse(rawBody);
    const scope = this.authorize(actor, body.scope_id, "write", "upsert");

    const experienceText = body.experience ? JSON.stringify(body.experience) : null;
    if (scanSensitive([body.title, body.summary, body.body_md, ...(experienceText ? [experienceText] : [])])) {
      this.recordAccess(actor, "upsert", body.scope_id, null, "denied", "sensitive_content");
      throw new HttpError(
        ERROR_CODES.MEMORY_SENSITIVE_CONTENT,
        loc("疑似凭据/敏感内容，已拒绝写入", "Suspected credentials or sensitive content; the write was refused"),
        loc("移除密钥/令牌后重试", "Remove the key or token and try again"),
      );
    }

    if (body.idempotency_key !== undefined) {
      const existing = this.store.findEntryByIdempotency(body.scope_id, body.idempotency_key);
      if (existing !== undefined) {
        this.recordAccess(actor, "upsert", body.scope_id, existing.id, "allowed", "idempotent");
        return {
          entry: this.entryView(existing),
          created: false,
          revision: Number(existing.revision),
        };
      }
      const tomb = this.store.findTombstoneByIdempotency(body.scope_id, body.idempotency_key);
      if (tomb !== undefined) {
        this.recordAccess(actor, "upsert", body.scope_id, null, "conflict", "tombstoned");
        throw new HttpError(
          ERROR_CODES.MEMORY_CONFLICT,
          loc("该幂等键对应的记忆已被遗忘，不可复活", "The memory behind that idempotency key has been forgotten and can't come back"),
          loc("使用新的幂等键或新的内容", "Use a new idempotency key or new content"),
        );
      }
    }

    const id = this.newId();
    const ts = this.now();
    const hash = this.contentHash(body.type, body.title, body.summary, body.body_md);
    const row: MemoryEntryRow = {
      id,
      scope_id: body.scope_id,
      type: body.type,
      title: body.title,
      summary: body.summary,
      body_md: body.body_md,
      status: "active",
      revision: 1,
      tags_json: JSON.stringify(body.tags),
      source_refs_json: JSON.stringify(body.source_refs),
      confidence: body.confidence ?? null,
      verified_at: null,
      expires_at: body.expires_at ?? null,
      experience_json: experienceText,
      idempotency_key: body.idempotency_key ?? null,
      created_at: ts,
      updated_at: ts,
    };
    this.store.insertMemoryEntry(row);
    this.store.insertMemoryRevision({
      id: this.newId(),
      entry_id: id,
      revision: 1,
      change_reason: body.change_reason ?? "create",
      changed_by: this.actorInfo(actor).label,
      content_hash: hash,
      created_at: ts,
    });
    this.recordAccess(actor, "upsert", scope.id, id, "allowed", "create");
    this.rebuildViews(scope.id);
    const latest = this.store.getMemoryEntry(id) ?? row;
    return { entry: this.entryView(latest), created: true, revision: 1 };
  }

  updateEntry(
    actor: MemoryActor,
    scopeId: string,
    entryId: string,
    rawBody: UpdateMemoryEntryBody,
  ): UpsertEntryResult {
    const body = updateMemoryEntryBodySchema.parse(rawBody);
    const scope = this.authorize(actor, scopeId, "write", "upsert");

    const entry = this.store.getMemoryEntry(entryId);
    if (entry === undefined || entry.scope_id !== scopeId) {
      this.recordAccess(actor, "upsert", scopeId, entryId, "not_found", "entry_missing");
      throw new HttpError(ERROR_CODES.MEMORY_ENTRY_NOT_FOUND, loc("记忆条目不存在或已遗忘", "That memory entry doesn't exist or has been forgotten"));
    }
    if (body.expected_revision !== Number(entry.revision)) {
      // C8/T04：同一次更新重试（幂等键相同、且正是上次写出的那一版）
      // 不是冲突，直接回报现状。工具桥断线重发不该让模型以为写失败了，
      // 更不该把 revision 再顶一格。
      if (
        body.idempotency_key !== undefined &&
        entry.idempotency_key === body.idempotency_key &&
        body.expected_revision === Number(entry.revision) - 1
      ) {
        this.recordAccess(actor, "upsert", scopeId, entryId, "allowed", "idempotent_update");
        return { entry: this.entryView(entry), created: false, revision: Number(entry.revision) };
      }
      this.recordAccess(actor, "upsert", scopeId, entryId, "conflict", "revision_conflict");
      throw new HttpError(
        ERROR_CODES.MEMORY_CONFLICT,
        loc("记忆版本冲突", "Memory version conflict"),
        loc("条目已被别处更新；重新读取当前 revision，再决定怎么改", "The entry was updated elsewhere; read the current revision again, then decide how to change it"),
        { entry_id: entryId, current_revision: Number(entry.revision) },
      );
    }

    const newTitle = body.title ?? entry.title;
    const newSummary = body.summary ?? entry.summary;
    const newBody = body.body_md ?? entry.body_md;
    const newType = body.type ?? entry.type;
    const nextExperienceJson =
      body.experience === undefined
        ? entry.experience_json
        : body.experience === null
          ? null
          : JSON.stringify(body.experience);

    if (scanSensitive([newTitle, newSummary, newBody, ...(nextExperienceJson ? [nextExperienceJson] : [])])) {
      this.recordAccess(actor, "upsert", scopeId, entryId, "denied", "sensitive_content");
      throw new HttpError(
        ERROR_CODES.MEMORY_SENSITIVE_CONTENT,
        loc("疑似凭据/敏感内容，已拒绝写入", "Suspected credentials or sensitive content; the write was refused"),
        loc("移除密钥/令牌后重试", "Remove the key or token and try again"),
      );
    }

    if (body.idempotency_key !== undefined) {
      const other = this.store.findEntryByIdempotency(scopeId, body.idempotency_key);
      if (other !== undefined && other.id !== entryId) {
        this.recordAccess(actor, "upsert", scopeId, entryId, "conflict", "idempotency_conflict");
        throw new HttpError(ERROR_CODES.MEMORY_CONFLICT, loc("幂等键已被其它记忆条目占用", "That idempotency key is already taken by another memory entry"), loc("使用新的幂等键", "Use a new idempotency key"));
      }
    }

    const ts = this.now();
    const newRevision = Number(entry.revision) + 1;
    // C8/T08：条件进 UPDATE 本身。上面的检查挡同进程的陈旧 revision，
    // CAS 挡双进程在检查和写入之间插队——冲突必须可见，不许静默覆盖。
    const written = this.store.updateMemoryEntryCas(entryId, body.expected_revision, {
      type: newType,
      title: newTitle,
      summary: newSummary,
      body_md: newBody,
      status: body.status ?? entry.status,
      revision: newRevision,
      tags_json: body.tags === undefined ? entry.tags_json : JSON.stringify(body.tags),
      source_refs_json:
        body.source_refs === undefined ? entry.source_refs_json : JSON.stringify(body.source_refs),
      confidence: body.confidence === undefined ? entry.confidence : body.confidence,
      verified_at: body.verified_at === undefined ? entry.verified_at : body.verified_at,
      expires_at: body.expires_at === undefined ? entry.expires_at : body.expires_at,
      experience_json: nextExperienceJson,
      idempotency_key: body.idempotency_key ?? entry.idempotency_key,
      updated_at: ts,
    });
    if (!written) {
      const current = this.store.getMemoryEntry(entryId);
      this.recordAccess(actor, "upsert", scopeId, entryId, "conflict", "revision_conflict_cas");
      throw new HttpError(
        ERROR_CODES.MEMORY_CONFLICT,
        loc("记忆版本冲突", "Memory version conflict"),
        loc("条目刚被别处更新；重新读取当前 revision，再决定怎么改", "The entry was just updated elsewhere; read the current revision again, then decide how to change it"),
        { entry_id: entryId, current_revision: current === undefined ? null : Number(current.revision) },
      );
    }
    this.store.insertMemoryRevision({
      id: this.newId(),
      entry_id: entryId,
      revision: newRevision,
      change_reason: body.change_reason ?? "update",
      changed_by: this.actorInfo(actor).label,
      content_hash: this.contentHash(newType, newTitle, newSummary, newBody),
      created_at: ts,
    });
    this.recordAccess(actor, "upsert", scope.id, entryId, "allowed", "update");
    this.rebuildViews(scopeId);
    const latest = this.store.getMemoryEntry(entryId);
    if (latest === undefined) {
      throw new HttpError(ERROR_CODES.MEMORY_ENTRY_NOT_FOUND, loc("记忆条目不存在或已遗忘", "That memory entry doesn't exist or has been forgotten"));
    }
    return { entry: this.entryView(latest), created: false, revision: newRevision };
  }

  readEntry(actor: MemoryActor, scopeId: string, entryId: string): { entry: NxmEntry; revisions: NxmRevision[] } {
    this.authorize(actor, scopeId, "read", "read");
    const entry = this.store.getMemoryEntry(entryId);
    if (
      entry === undefined ||
      entry.scope_id !== scopeId ||
      this.store.findLatestTombstone(scopeId, entryId) !== undefined
    ) {
      this.recordAccess(actor, "read", scopeId, entryId, "not_found", null);
      throw new HttpError(ERROR_CODES.MEMORY_ENTRY_NOT_FOUND, loc("记忆条目不存在或已遗忘", "That memory entry doesn't exist or has been forgotten"));
    }
    this.recordAccess(actor, "read", scopeId, entryId, "allowed", null);
    return {
      entry: this.entryView(entry),
      revisions: this.store.listMemoryRevisions(entryId).map((row) => this.revisionView(row)),
    };
  }

  search(actor: MemoryActor, scopeId: string, rawQuery: MemorySearchQuery): MemorySearchResult {
    const query = memorySearchQuerySchema.parse(rawQuery);
    this.authorize(actor, scopeId, "read", "search");
    const status = query.status ?? "active";
    const offset = query.offset ?? 0;
    const filter: { query?: string; type?: string; tag?: string; status?: string; limit: number; offset?: number } = {
      status,
      limit: query.limit,
      offset,
    };
    if (query.query !== undefined) filter.query = query.query;
    if (query.type !== undefined) filter.type = query.type;
    if (query.tag !== undefined) filter.tag = query.tag;
    const { rows, total } = this.store.searchMemoryEntries(scopeId, filter);
    this.recordAccess(actor, "search", scopeId, null, "allowed", null);
    const hasMore = offset + rows.length < Number(total);
    return memorySearchResultSchema.parse({
      scope_id: scopeId,
      items: rows.map((row) => this.entryView(row)),
      total: Number(total),
      offset,
      limit: query.limit,
      has_more: hasMore,
      next_offset: hasMore ? offset + rows.length : null,
    });
  }

  // ---------- 遗忘 / 规则提案 / 工具分发 ----------

  forget(actor: MemoryActor, scopeId: string, entryId: string, rawBody: ForgetEntryBody): MemoryForgetResult {
    const body = forgetEntryBodySchema.parse(rawBody);
    this.authorize(actor, scopeId, "forget", "forget");
    const entry = this.store.getMemoryEntry(entryId);
    if (entry === undefined || entry.scope_id !== scopeId) {
      this.recordAccess(actor, "forget", scopeId, entryId, "not_found", null);
      throw new HttpError(ERROR_CODES.MEMORY_ENTRY_NOT_FOUND, loc("记忆条目不存在或已遗忘", "That memory entry doesn't exist or has been forgotten"));
    }
    const ts = this.now();

    if (body.mode === "delete") {
      this.store.insertMemoryTombstone({
        id: this.newId(),
        scope_id: scopeId,
        entry_id: entryId,
        entry_revision: Number(entry.revision),
        reason: body.reason,
        idempotency_key: entry.idempotency_key ?? null,
        created_at: ts,
      });
      this.store.deleteMemoryEntry(entryId);
      this.recordAccess(actor, "forget", scopeId, entryId, "allowed", "delete");
      this.rebuildViews(scopeId);
      const latest = this.store.findLatestTombstone(scopeId, entryId);
      return {
        entry_id: entryId,
        mode: "delete",
        tombstone: latest === undefined ? null : this.tombstoneView(latest),
        scope_id: scopeId,
        revision: Number(entry.revision),
        forgotten: true,
      };
    }

    const newRevision = Number(entry.revision) + 1;
    this.store.updateMemoryEntry(entryId, { status: "archived", revision: newRevision, updated_at: ts });
    this.store.insertMemoryRevision({
      id: this.newId(),
      entry_id: entryId,
      revision: newRevision,
      change_reason: `forget:archive: ${body.reason}`,
      changed_by: this.actorInfo(actor).label,
      content_hash: this.contentHash(entry.type, entry.title, entry.summary, entry.body_md),
      created_at: ts,
    });
    this.recordAccess(actor, "forget", scopeId, entryId, "allowed", "archive");
    this.rebuildViews(scopeId);
    return {
      entry_id: entryId,
      mode: "archive",
      tombstone: null,
      scope_id: scopeId,
      revision: newRevision,
      forgotten: true,
    };
  }

  proposeRule(actor: MemoryActor, rawInput: MemoryToolProposeRuleInput): MemoryRuleProposal {
    const input = memoryToolProposeRuleInputSchema.parse(rawInput);
    this.authorize(actor, input.scope_id, "write", "propose_rule");
    // C8：依据条目必须真在这个作用域里，不然提案就成了跨 scope 引用
    // 私有条目 id 的后门；提案正文也过敏感筛查，规则里不该有密钥。
    for (const id of input.source_entry_ids) {
      const row = this.store.getMemoryEntry(id);
      if (row === undefined || row.scope_id !== input.scope_id) {
        this.recordAccess(actor, "propose_rule", input.scope_id, id, "denied", "source_out_of_scope");
        throw new HttpError(
          ERROR_CODES.MEMORY_ENTRY_NOT_FOUND,
          loc("依据条目不在这个作用域里", "The source entries aren't in this scope"),
          loc("source_entry_ids 只能引用同一作用域的条目", "source_entry_ids can only reference entries in the same scope"),
        );
      }
    }
    if (scanSensitive([input.title, input.rationale, input.proposed_rule])) {
      this.recordAccess(actor, "propose_rule", input.scope_id, null, "denied", "sensitive_content");
      throw new HttpError(ERROR_CODES.MEMORY_SENSITIVE_CONTENT, loc("疑似凭据/敏感内容，已拒绝提案", "Suspected credentials or sensitive content; the proposal was refused"));
    }
    const row: MemoryRulesProposalRow = {
      id: this.newId(),
      scope_id: input.scope_id,
      title: input.title,
      rationale: input.rationale,
      proposed_rule: input.proposed_rule,
      source_entry_ids_json: JSON.stringify(input.source_entry_ids),
      status: "pending_approval",
      created_at: this.now(),
    };
    this.store.insertMemoryRuleProposal(row);
    this.recordAccess(actor, "propose_rule", input.scope_id, null, "allowed", null);
    const inserted = this.store.getMemoryRuleProposal(row.id) ?? row;
    return this.proposalView(inserted);
  }

  // ---------- CT5：会话记忆设置 / 导出导入 / 规则提案处置 / 授权列表（D-046） ----------

  /** 读取会话记忆设置；无记录时返回 default / extract_enabled=true / epoch 缺省值。 */
  getSessionMemorySettings(sessionId: string): SessionMemorySettings {
    const row = this.store.getSessionMemorySettings(sessionId);
    if (row === undefined) {
      return sessionMemorySettingsSchema.parse({
        session_id: sessionId,
        mode: "default",
        extract_enabled: true,
        private: false,
        updated_at: "1970-01-01T00:00:00.000Z",
      });
    }
    return sessionMemorySettingsSchema.parse({
      session_id: row.session_id,
      mode: row.mode,
      extract_enabled: Number(row.extract_enabled) === 1,
      private: Number(row.private ?? 0) === 1,
      updated_at: row.updated_at,
    });
  }

  /** 合并补丁并持久化会话记忆设置（未提供字段沿用当前值；updated_at=now）。 */
  patchSessionMemorySettings(
    sessionId: string,
    rawPatch: PatchSessionMemorySettingsBody,
  ): SessionMemorySettings {
    const patch = patchSessionMemorySettingsBodySchema.parse(rawPatch);
    const current = this.getSessionMemorySettings(sessionId);
    const next = sessionMemorySettingsSchema.parse({
      session_id: sessionId,
      mode: patch.mode ?? current.mode,
      extract_enabled: patch.extract_enabled ?? current.extract_enabled,
      private: patch.private ?? current.private,
      updated_at: this.now(),
    });
    this.store.upsertSessionMemorySettings({
      session_id: next.session_id,
      mode: next.mode,
      extract_enabled: next.extract_enabled ? 1 : 0,
      private: next.private ? 1 : 0,
      updated_at: next.updated_at,
    });
    return next;
  }

  /** 导出作用域全部条目（active + archived，按 store 排序）。 */
  exportScope(actor: MemoryActor, scopeId: string): MemoryExport {
    // T09：导出是用户本人的事。会话就算绑着这个作用域，也只能按需
    // 检索条目，不许把整个作用域打包带走。
    if (actor.kind === "session" || actor.kind === "reviewer") {
      this.recordAccess(actor, "export", scopeId, null, "denied", "export_owner_only");
      throw new HttpError(ERROR_CODES.MEMORY_ACCESS_DENIED, loc("导出记忆只能由用户本人在记忆管理里做", "Only you can export memory, from memory management"));
    }
    const scope = this.authorize(actor, scopeId, "read", "export");
    const entries = this.store.listMemoryEntries(scopeId);
    return memoryExportSchema.parse({
      schema_version: 1,
      exported_at: this.now(),
      scope: this.scopeView(scope),
      entries: entries.map((row) => this.entryView(row)),
    });
  }

  /**
   * 批量导入条目到目标作用域：条目 scope_id 统一覆写为 target_scope_id；
   * 敏感内容 / 命中 tombstone 幂等键逐条跳过并计入 skipped，其它异常照常抛出。
   */
  importEntries(actor: MemoryActor, rawBody: MemoryImportBody): MemoryImportResponse {
    const body = memoryImportBodySchema.parse(rawBody);
    const target = this.store.getMemoryScope(body.target_scope_id);
    if (target === undefined) {
      throw new HttpError(ERROR_CODES.MEMORY_SCOPE_NOT_FOUND, loc(`记忆作用域不存在: ${body.target_scope_id}`, `Memory scope doesn't exist: ${body.target_scope_id}`));
    }
    this.authorize(actor, target.id, "write", "import");
    let created = 0;
    let updated = 0;
    let skipped = 0;
    const entries: NxmEntry[] = [];
    for (const entry of body.entries) {
      try {
        const result = this.upsertEntry({ kind: "owner" }, {
          ...entry,
          scope_id: body.target_scope_id,
        });
        if (result.created) created += 1;
        else updated += 1;
        entries.push(result.entry);
      } catch (error) {
        if (
          error instanceof HttpError &&
          (error.code === ERROR_CODES.MEMORY_SENSITIVE_CONTENT ||
            error.code === ERROR_CODES.MEMORY_CONFLICT)
        ) {
          skipped += 1;
          continue;
        }
        throw error;
      }
    }
    return memoryImportResponseSchema.parse({ created, updated, skipped, entries });
  }

  /** 规则提案列表（owner 读；不存在作用域由 authorize 抛 404）。 */
  listRuleProposals(actor: MemoryActor, scopeId: string): MemoryRuleProposal[] {
    this.authorize(actor, scopeId, "read", "manage");
    return this.store.listMemoryRuleProposals(scopeId).map((row) => this.proposalView(row));
  }

  /** 人工审批规则提案：仅 owner、仅 pending_approval 可处置。 */
  respondRuleProposal(
    actor: MemoryActor,
    proposalId: string,
    rawBody: RespondMemoryRuleProposalBody,
  ): MemoryRuleProposal {
    const body = respondMemoryRuleProposalBodySchema.parse(rawBody);
    const row = this.store.getMemoryRuleProposal(proposalId);
    if (row === undefined) {
      throw new HttpError(ERROR_CODES.MEMORY_NOT_FOUND, loc("规则提案不存在", "That rule proposal doesn't exist"));
    }
    if (actor.kind !== "owner") {
      this.recordAccess(actor, "manage", row.scope_id, proposalId, "denied", "owner_only");
      throw new HttpError(ERROR_CODES.MEMORY_ACCESS_DENIED, loc("仅所有者可处置规则提案", "Only the owner can settle rule proposals"));
    }
    if (row.status !== "pending_approval") {
      throw new HttpError(ERROR_CODES.MEMORY_CONFLICT, loc("规则提案已处置", "The rule proposal has already been settled"), loc("仅 pending_approval 的提案可审批", "Only a pending_approval proposal can be reviewed"));
    }
    this.store.updateMemoryRuleProposalStatus(
      proposalId,
      body.decision === "approve" ? "approved" : "rejected",
    );
    const latest = this.store.getMemoryRuleProposal(proposalId) ?? row;
    return this.proposalView(latest);
  }

  /** 作用域授权列表（owner 读；不存在作用域由 authorize 抛 404）。 */
  listGrants(actor: MemoryActor, scopeId: string): MemoryScopeGrant[] {
    this.authorize(actor, scopeId, "read", "manage");
    return this.store.listScopeGrants(scopeId).map((row) => this.grantView(row));
  }

  // ---------- C9：会话删除的记忆半边（预览扫描与执行共用一份计划） ----------

  /**
   * 扫出删这个会话会连带碰到的记忆数据：来源引用指向本会话/其回合的条目、
   * payload 里带着本会话原文的后台任务、会话的作用域授权。
   * 只读扫描，不改库——预览和真正删除都从这里拿数。
   */
  planSessionMemoryDeletion(sessionId: string, turnIds: readonly string[]): {
    entryIds: string[];
    jobIds: string[];
    grantCount: number;
  } {
    const refs = new Set([`session:${sessionId}`, ...turnIds.map((id) => `turn:${id}`)]);
    const entryIds = this.store
      .listAllMemoryEntries()
      .filter((row) => parseJsonArray(row.source_refs_json).some((ref) => refs.has(ref)))
      .map((row) => row.id);
    const jobIds: string[] = [];
    for (const job of this.store.listAllMemoryJobs()) {
      let payload: unknown;
      try {
        payload = JSON.parse(job.payload_json) as unknown;
      } catch {
        continue;
      }
      if (
        payload !== null &&
        typeof payload === "object" &&
        (payload as Record<string, unknown>)["session_id"] === sessionId
      ) {
        jobIds.push(job.id);
      }
    }
    return {
      entryIds,
      jobIds,
      grantCount: this.store.listGrantsForPrincipal("session", sessionId).length,
    };
  }

  /**
   * 执行记忆半边的删除。默认只把来源引用摘干净、条目留下；
   * deleteDerived=true 时派生条目走正式遗忘（墓碑+真删），旧版本复活不了。
   * dream 快照/报告里残留的 session:/turn: 引用一并抹掉，视图最后重建。
   */
  deleteSessionMemoryData(
    sessionId: string,
    turnIds: readonly string[],
    options: { deleteDerived: boolean },
  ): { sourceRefs: number; jobs: number; grants: number; derivedDeleted: number } {
    const plan = this.planSessionMemoryDeletion(sessionId, turnIds);
    const refs = new Set([`session:${sessionId}`, ...turnIds.map((id) => `turn:${id}`)]);
    const touchedScopes = new Set<string>();
    let derivedDeleted = 0;

    for (const entryId of plan.entryIds) {
      const entry = this.store.getMemoryEntry(entryId);
      if (entry === undefined) continue;
      touchedScopes.add(entry.scope_id);
      if (options.deleteDerived) {
        this.forget({ kind: "owner" }, entry.scope_id, entryId, {
          reason: "删除会话时连带删除派生记忆",
          mode: "delete",
        });
        derivedDeleted += 1;
      } else {
        const kept = parseJsonArray(entry.source_refs_json).filter((ref) => !refs.has(ref));
        this.store.updateMemoryEntry(entryId, {
          source_refs_json: JSON.stringify(kept),
          updated_at: this.now(),
        });
      }
    }

    this.store.transaction(() => {
      for (const jobId of plan.jobIds) this.store.deleteMemoryJob(jobId);
      // 留下的 dream 快照可能在删除前抄过条目来源；把引用串本身抹掉，不留可关联的 id。
      for (const run of this.store.listAllDreamRuns()) {
        const scrub = (text: string | null): string | null => {
          if (text === null) return null;
          let out = text;
          for (const ref of refs) out = out.split(ref).join("deleted-session");
          return out;
        };
        const report = scrub(run.report_json);
        const snapshot = scrub(run.snapshot_json);
        if (report !== run.report_json || snapshot !== run.snapshot_json) {
          this.store.updateDreamRunText(run.id, report, snapshot);
        }
      }
      this.store.deleteGrantsForPrincipal("session", sessionId);
      this.store.deleteSessionMemorySettings(sessionId);
    });

    for (const scopeId of touchedScopes) {
      if (this.store.getMemoryScope(scopeId) !== undefined) this.rebuildViews(scopeId);
    }
    return {
      sourceRefs: plan.entryIds.length,
      jobs: plan.jobIds.length,
      grants: plan.grantCount,
      derivedDeleted,
    };
  }

  private parseToolInput<T>(schema: { parse: (value: unknown) => T }, raw: unknown): T {
    try {
      return schema.parse(raw);
    } catch (error) {
      const issues = (error as { issues?: unknown }).issues;
      const details: Record<string, unknown> = {};
      if (Array.isArray(issues)) {
        // 只保留 path/message，避免把入参原文写进错误响应。
        details.issues = issues.slice(0, 10).map((issue) => {
          const record = issue as { path?: unknown; message?: unknown };
          return {
            path: Array.isArray(record.path) ? record.path.map((part) => String(part)) : [],
            message: typeof record.message === "string" ? record.message : "",
          };
        });
      }
      throw new HttpError(ERROR_CODES.MEMORY_TOOL_INVALID, loc("记忆工具参数非法", "Invalid memory tool parameters"), null, details);
    }
  }

  /**
   * 统一记忆工具分发（C8 工具层语义，通道归 A8）。
   *
   * 强制全在服务端、每次现查：先对账绑定（authorize 里），再过隐私模式闸，
   * 最后查 grant。模板里没列某个工具只是说明，模型真调过来照样被拒——
   * 审计里「工具层完全没有强制」的 P0 就是缺这一整层。
   * `source` 是可信身份带的回合信息，只进来源引用，不参与授权。
   */
  invokeTool(
    actor: MemoryActor,
    tool: string,
    rawInput: unknown,
    source?: { turnId?: string | null },
  ): unknown {
    if (actor.kind === "session") {
      const need = TOOL_MEMORY_NEED[tool];
      if (need !== undefined) this.assertSessionMemoryAllowed(actor.id, need.need, need.action);
    }
    switch (tool) {
      case "nexus_memory.index": {
        const input = this.parseToolInput(memoryToolIndexInputSchema, rawInput);
        return input.max_tokens === undefined
          ? this.index(actor, input.scope_id)
          : this.index(actor, input.scope_id, { maxTokens: input.max_tokens });
      }
      case "nexus_memory.search": {
        const input = this.parseToolInput(memoryToolSearchInputSchema, rawInput);
        const query: MemorySearchQuery = { query: input.query, limit: input.limit, offset: input.offset };
        if (input.type !== undefined) query.type = input.type;
        if (input.tag !== undefined) query.tag = input.tag;
        if (input.status !== undefined) query.status = input.status;
        return this.search(actor, input.scope_id, query);
      }
      case "nexus_memory.read": {
        const input = this.parseToolInput(memoryToolReadInputSchema, rawInput);
        return this.readEntry(actor, input.scope_id, input.entry_id);
      }
      case "nexus_memory.upsert": {
        const input = this.parseToolInput(memoryToolUpsertInputSchema, rawInput);
        // 来源由服务端补：模型给的 source_refs 是证据出处，会话/回合
        // 引用不许它自己编（删会话时靠真引用找派生条目）。它自报的
        // session:/turn: 引用一律剔掉，再写上真的。
        const refs = (input.source_refs ?? []).filter(
          (ref) => !ref.startsWith("session:") && !ref.startsWith("turn:"),
        );
        if (actor.kind === "session") {
          refs.push(`session:${actor.id}`);
          if (source?.turnId) refs.push(`turn:${source.turnId}`);
        }
        if (input.entry_id !== undefined) {
          // 先过授权再碰条目行，别拿没绑上的作用域去读人家的来源引用。
          this.authorize(actor, input.scope_id, "write", "upsert");
          const patch: UpdateMemoryEntryBody = {
            expected_revision: input.expected_revision!,
            ...(input.type !== undefined ? { type: input.type } : {}),
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.summary !== undefined ? { summary: input.summary } : {}),
            ...(input.body_md !== undefined ? { body_md: input.body_md } : {}),
            ...(input.tags !== undefined ? { tags: input.tags } : {}),
            // 更新时来源只增不减：旧证据还在，这次的会话引用补进去。
            source_refs: [
              ...new Set([
                ...parseJsonArray(
                  this.store.getMemoryEntry(input.entry_id)?.source_refs_json ?? "[]",
                ),
                ...refs,
              ]),
            ],
            ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
            ...(input.expires_at !== undefined ? { expires_at: input.expires_at } : {}),
            ...(input.experience !== undefined ? { experience: input.experience } : {}),
            ...(input.idempotency_key !== undefined
              ? { idempotency_key: input.idempotency_key }
              : {}),
            ...(input.change_reason !== undefined ? { change_reason: input.change_reason } : {}),
          };
          return this.updateEntry(actor, input.scope_id, input.entry_id, patch);
        }
        return this.upsertEntry(actor, {
          scope_id: input.scope_id,
          type: input.type!,
          title: input.title!,
          summary: input.summary ?? "",
          body_md: input.body_md!,
          tags: input.tags ?? [],
          source_refs: refs,
          ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
          ...(input.expires_at !== undefined ? { expires_at: input.expires_at } : {}),
          ...(input.experience !== undefined ? { experience: input.experience } : {}),
          ...(input.idempotency_key !== undefined
            ? { idempotency_key: input.idempotency_key }
            : {}),
          ...(input.change_reason !== undefined ? { change_reason: input.change_reason } : {}),
        });
      }
      case "nexus_memory.forget": {
        const input = this.parseToolInput(memoryToolForgetInputSchema, rawInput);
        return this.forget(actor, input.scope_id, input.entry_id, {
          reason: input.reason,
          mode: input.mode,
        });
      }
      case "nexus_memory.propose_rule": {
        const input = this.parseToolInput(memoryToolProposeRuleInputSchema, rawInput);
        return this.proposeRule(actor, input);
      }
      default:
        throw new HttpError(ERROR_CODES.MEMORY_TOOL_NOT_FOUND, loc(`未知记忆工具: ${tool}`, `Unknown memory tool: ${tool}`));
    }
  }

  /**
   * A8 工具桥的正式入口：可信身份进来，结构化结果出去（S3 §8）。
   *
   * 身份里只有 session_id 参与授权（见 trustedMemoryIdentitySchema 的
   * 说明）；作用域、隐私模式、成员关系全部现查。失败不抛异常——桥把
   * {ok:false,error} 原样交给模型，模型看得见错误码和能不能重试，
   * 就没借口口头答应「已记住」。
   */
  invokeToolForIdentity(
    identity: TrustedMemoryIdentity,
    tool: string,
    rawInput: unknown,
  ): MemoryToolStructuredResult {
    try {
      const result = this.invokeTool({ kind: "session", id: identity.session_id }, tool, rawInput, {
        turnId: identity.turn_id ?? null,
      });
      return { ok: true, tool, result };
    } catch (error) {
      if (error instanceof HttpError) {
        return {
          ok: false,
          tool,
          error: {
            code: error.code,
            message: error.message,
            hint: error.hint,
            // 版本冲突重读后重试有意义；权限/隐私/敏感内容重试多少次都一样。
            retryable: error.code === ERROR_CODES.MEMORY_CONFLICT,
            ...(Object.keys(error.details).length > 0 ? { details: error.details } : {}),
          },
        };
      }
      throw error;
    }
  }
}
