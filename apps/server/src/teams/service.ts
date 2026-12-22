// 团队运行时服务（04a）：团队创建/查询、成员增改、事件记录与订阅。
// 规格：docs/TEAM_RUNTIME_SPEC.md §2 表、§3.2 成员状态、§5 端点语义、§6 错误码。
// 本单不含任务、消息/信箱、暂停恢复、worker。
// 本单（04c）追加：消息发送/收件箱/repair、团队与成员生命周期。
import { randomUUID } from "node:crypto";
import { localized } from "../locale.js";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { type LocalizedText, loc,
  ERROR_CODES,
  dispatchRecordSchema,
  honestStateOf,
  type AddTeamMemberBody,
  type AdjudicateTeamTaskBody,
  type CompleteTeamBody,
  type PatchTeamBody,
  type CreateTeamBody,
  type CreateTeamTaskBody,
  type HarnessDescriptor,
  type PatchTeamMemberBody,
  type PatchTeamTaskBody,
  type SendTeamMessageBody,
  type SessionView,
  type Team,
  type TeamArtifact,
  type TeamAttempt,
  type TeamDelivery,
  type TeamDeliveryStatus,
  type TeamEvent,
  type TeamEventType,
  type TeamIdentity,
  type TeamMember,
  type TeamMemberRole,
  type TeamMemberStatus,
  type TeamMessage,
  type TeamMessageKind,
  type TeamStatus,
  type TeamTask,
  type TeamTaskStatus,
  type AcceptanceCheck,
  type TurnError,
  type VerifyTeamMessageIdentityResponse,
} from "@nexuscore/contracts";
import {
  TEAM_IDENTITY_PRINCIPAL_KIND,
  computeTeamMessageDigest,
  ensureTeamIdentityRecord,
  issueTeamIdentityRecord,
  parseCredentialScopes,
  teamIdentityPrincipalId,
  type IdentityService,
} from "../identity.js";
import type {
  Store,
  TeamAttemptRow,
  TeamDeliveryRow,
  TeamEventRow,
  TeamMemberRow,
  TeamMessageRow,
  TeamRow,
  TeamTaskRow,
} from "../db.js";
import { actionHashOf, approvalDetail } from "../approvals/service.js";
import { HttpError, unavailableError } from "../errors.js";
import { ensureProject } from "../work/projects.js";
import type { CreateSessionInput, InternalSessionOrigin, PatchSessionInput } from "../runtime.js";
import {
  assertAcyclic,
  assertTransition,
  computeFailureBlocked,
  computeUnblocked,
  consumedAttempts,
  deriveInitialStatus,
  normalizeArtifacts,
  normalizeDependsOn,
  normalizeScope,
} from "./board.js";
import {
  deliveryFileName,
  readDelivery,
  repairMailbox,
  writeDelivery,
  type MailboxFile,
} from "./mailbox.js";
import { buildAndStoreHandoff } from "./handoff.js";
import { redactDeep } from "../tool-bridge/redact.js";

/** SessionRuntime 的结构子集（测试可传真实 SessionRuntime）。 */
export interface TeamSessionPort {
  listHarnesses(): Promise<HarnessDescriptor[]>;
  getSession(id: string): SessionView;
  createSession(input: CreateSessionInput, internal?: InternalSessionOrigin): Promise<SessionView>;
  patchSession(id: string, patch: PatchSessionInput): Promise<SessionView>;
  cancel(id: string): Promise<{ turn_id: string }>;
}

/** A4 实例口子（延迟引用，app 里 providers 先建、teams 后建，其实可以直接给）。 */
export interface TeamInstancePort {
  getInstance(id: string): {
    id: string;
    harness: string;
    slot: string | null;
    profile: string | null;
    defaults: { model: string | null; effort: string | null; permission_preset: string | null };
  };
  bindSession(sessionId: string, instanceId: string): unknown;
  instanceForSession(sessionId: string): string | null;
}

export interface TeamServiceOptions {
  store: Store;
  dataDir: string;
  runtime: TeamSessionPort;
  now?: () => string;
  newId?: () => string;
  instances?: TeamInstancePort;
  /** 预算服务建在 teams 之后，用延迟引用；暂停/归档释放没启动的预留靠它。 */
  budget?: () => { releaseReservation(id: string): void } | null;
  /** 8.6：可选注入 IdentityService（未注入时直接基于 Store 自签发团队身份令牌）。 */
  identity?: IdentityService;
  /** B6：隔离服务也建在 teams 之后；审批里批合并靠延迟引用真合并。 */
  /**
   * B11：使命侧的审批执行（换绑等）。团队服务不认识使命 Agent，
   * 批准时把不认识的 kind 交给这个钩子真执行；钩子没接或不认识，
   * 批准就明确报错，不许改个状态装执行了。
   */
  approvalExecutor?: ((
    teamId: string,
    kind: string,
    payload: Record<string, unknown>,
    requestedByMemberId: string | null,
  ) => Promise<Record<string, unknown> | null>) | undefined;
  isolation?: () => {
    mergeIsolation(teamId: string, taskId: string, body: { isolation_id?: string }): Promise<unknown>;
    mainWorkspaceOf(teamId: string): string | null;
  } | null;
}

/** 项目目录必须是真存在的目录。写错路径当场拒，别等任务启动才发现。 */
export function assertWorkspaceDir(path: string | null | undefined): string | null {
  if (path === null || path === undefined || path.trim() === "") return null;
  const value = path.trim();
  if (!existsSync(value) || !statSync(value).isDirectory()) {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc(`项目目录不存在或不是目录：${value}`, `The project directory doesn't exist or isn't a directory: ${value}`),
      loc("给一个这台机器上真实存在的目录", "Give a directory that really exists on this machine"),
    );
  }
  return value;
}

export function teamView(row: TeamRow): Team {
  return {
    id: row.id,
    name: row.name,
    parent_session_id: row.parent_session_id,
    status: row.status as TeamStatus,
    lead_member_id: row.lead_member_id,
    max_messages: row.max_messages,
    max_members: row.max_members ?? 8,
    discussion_turn_budget: row.discussion_turn_budget ?? 40,
    discussion_turns_used: row.discussion_turns_used ?? 0,
    broadcast_cooldown_seconds: row.broadcast_cooldown_seconds ?? 0,
    closeout: (parseJsonOrNull(row.closeout_json ?? null) as Record<string, unknown> | null) ?? null,
    workspace_path: row.workspace_path ?? null,
    project_id: row.project_id ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function parseJsonOrNull(raw: string | null): unknown {
  if (raw === null) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function memberView(row: TeamMemberRow): TeamMember {
  const scope = parseJsonOrNull(row.writable_scope_json);
  const lastError = parseJsonOrNull(row.last_error_json);
  return {
    id: row.id,
    team_id: row.team_id,
    name: row.name,
    role: row.role as TeamMemberRole,
    harness_id: row.harness_id,
    harness_slot: row.harness_slot,
    harness_profile: row.harness_profile,
    model: row.model,
    effort: row.effort,
    permission_mode: row.permission_mode,
    writable_scope: Array.isArray(scope) ? (scope as string[]) : null,
    status: row.status as TeamMemberStatus,
    session_id: row.session_id,
    instance_id: row.instance_id ?? null,
    workspace_path: row.workspace_path ?? null,
    removed_at: row.removed_at ?? null,
    last_seen_at: row.last_seen_at ?? null,
    last_error: lastError === null ? null : (lastError as TurnError),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** 任务行 → 契约视图：depends_on / writable_scope / artifacts 由 *_json 解析。 */
export function taskView(row: TeamTaskRow): TeamTask {
  const scope = parseJsonOrNull(row.writable_scope_json);
  const dependsOn = parseJsonOrNull(row.depends_on_json);
  const artifacts = parseJsonOrNull(row.artifacts_json);
  return {
    id: row.id,
    team_id: row.team_id,
    title: row.title,
    description: row.description,
    acceptance: row.acceptance,
    assignee_member_id: row.assignee_member_id,
    status: row.status as TeamTaskStatus,
    priority: row.priority,
    depends_on: Array.isArray(dependsOn) ? (dependsOn as string[]) : [],
    writable_scope: Array.isArray(scope) ? (scope as string[]) : null,
    artifacts: Array.isArray(artifacts) ? (artifacts as TeamArtifact[]) : [],
    max_attempts: row.max_attempts,
    attempt_count: row.attempt_count,
    result_summary: row.result_summary,
    created_by_member_id: row.created_by_member_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    started_at: row.started_at,
    ended_at: row.ended_at,
    // M4：自动派单开关与最近一次派单摘要（坏 JSON / 缺失 → null）。
    auto_dispatch: (row.auto_dispatch ?? 0) === 1,
    dispatch: parseDispatchRecord(row.dispatch_json),
    status_reason: row.status_reason ?? null,
    result: (parseJsonOrNull(row.result_json ?? null) as Record<string, unknown> | null) ?? null,
    task_kind: row.task_kind === "exploration" ? "exploration" : "work",
    acceptance_checks: (parseJsonOrNull(row.acceptance_checks_json ?? null) as AcceptanceCheck[] | null) ?? [],
    acceptance_commands_approved: (row.acceptance_commands_approved ?? 1) === 1,
    include_dirty_workspace: (row.include_dirty_workspace ?? 0) === 1,
    rework_count: row.rework_count ?? 0,
    gate: (parseJsonOrNull(row.gate_json ?? null) as Record<string, unknown> | null) ?? null,
    handoff_id: row.handoff_id ?? null,
    budget_tokens: row.budget_tokens ?? null,
  };
}

/** 派单摘要：缺失或坏 JSON / 不合契约 → null。 */
function parseDispatchRecord(raw: string | null | undefined): TeamTask["dispatch"] {
  if (typeof raw !== "string") return null;
  try {
    const parsed = dispatchRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** 消息行 → 契约视图（auto_reply 由 0/1 转布尔）。 */
export function messageView(row: TeamMessageRow): TeamMessage {
  return {
    id: row.id,
    client_message_id: row.client_message_id,
    team_id: row.team_id,
    from_member_id: row.from_member_id,
    kind: row.kind as TeamMessageKind,
    to_member_id: row.to_member_id,
    body: row.body,
    auto_reply: row.auto_reply === 1,
    sender_kind: (row.sender_kind ?? "member") as "member" | "system" | "user",
    in_reply_to_message_id: row.in_reply_to_message_id,
    identity_source: (row.identity_source ?? null) as TeamMessage["identity_source"],
    identity_credential_id: row.identity_credential_id ?? null,
    identity_fingerprint: row.identity_fingerprint ?? null,
    identity_digest: row.identity_digest ?? null,
    created_at: row.created_at,
  };
}

/** 投递行 → 契约视图。 */
export function deliveryView(row: TeamDeliveryRow): TeamDelivery {
  return {
    id: row.id,
    team_id: row.team_id,
    message_id: row.message_id,
    recipient_member_id: row.recipient_member_id,
    seq: row.seq,
    status: row.status as TeamDeliveryStatus,
    delivered_at: row.delivered_at,
    delivered_turn_id: row.delivered_turn_id,
    claimed_at: row.claimed_at ?? null,
    acknowledged_at: row.acknowledged_at ?? null,
    wake_attempts: row.wake_attempts ?? 0,
    next_attempt_at: row.next_attempt_at ?? null,
    last_error: parseJsonOrNull(row.last_error_json ?? null) as Record<string, unknown> | null,
    validation_error: row.validation_error,
    file_rel: row.file_rel,
    created_at: row.created_at,
  };
}

/** 尝试行 → 契约视图：error / usage 由 *_json 解析（空或坏 JSON 为 null）。 */
export function attemptView(row: TeamAttemptRow): TeamAttempt {
  return {
    id: row.id,
    task_id: row.task_id,
    member_id: row.member_id,
    team_id: row.team_id,
    attempt_no: row.attempt_no,
    status: row.status as TeamAttempt["status"],
    session_id: row.session_id,
    turn_id: row.turn_id,
    error: parseJsonOrNull(row.error_json) as TeamAttempt["error"],
    usage: parseJsonOrNull(row.usage_json) as TeamAttempt["usage"],
    result_text: row.result_text,
    created_at: row.created_at,
    started_at: row.started_at,
    ended_at: row.ended_at,
    isolation_id: row.isolation_id ?? null,
    acceptance: (parseJsonOrNull(row.acceptance_json ?? null) as Record<string, unknown> | null) ?? null,
  };
}

/** 事件行 → 契约视图：data 由 data_json 解析，解析失败或非对象时为 {}。 */
export function teamEventView(row: TeamEventRow): TeamEvent {
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.data_json);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    // 坏 JSON 不应让事件查询失败，降级为空对象。
  }
  return {
    seq: row.seq,
    team_id: row.team_id,
    ts: row.ts,
    type: row.type as TeamEventType,
    data,
  };
}

function messageInvalid(message: string | LocalizedText, hint: string | LocalizedText): HttpError {
  return new HttpError(ERROR_CODES.TEAM_MESSAGE_INVALID, message, hint);
}

function taskNotFound(taskId: string): HttpError {
  return new HttpError(ERROR_CODES.TEAM_TASK_NOT_FOUND, loc(`找不到团队任务: ${taskId}`, `Team task not found: ${taskId}`), loc("检查任务 id", "Check the task id"));
}

function teamNotFound(teamId: string): HttpError {
  return new HttpError(ERROR_CODES.TEAM_NOT_FOUND, loc(`找不到团队: ${teamId}`, `Team not found: ${teamId}`), loc("检查团队 id", "Check the team id"));
}

function memberNotFound(memberId: string): HttpError {
  return new HttpError(ERROR_CODES.TEAM_MEMBER_NOT_FOUND, loc(`找不到团队成员: ${memberId}`, `Team member not found: ${memberId}`), loc("检查成员 id", "Check the member id"));
}

function duplicateName(name: string): HttpError {
  return new HttpError(
    ERROR_CODES.VALIDATION_INVALID_REQUEST,
    loc(`成员名称重复: ${name}`, `Duplicate member name: ${name}`),
    loc("同一团队内成员名称必须唯一", "Member names must be unique within a team"),
  );
}

function invalidTeamState(message: string | LocalizedText, hint: string | LocalizedText): HttpError {
  return new HttpError(ERROR_CODES.TEAM_INVALID_STATE, message, hint);
}

export class TeamService {
  private readonly store: Store;
  private readonly runtime: TeamSessionPort;
  private readonly dataDir: string;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly listeners = new Set<(event: TeamEvent) => void>();
  /** 正在创建团队的父会话 id（createTeam 的 await 区间互斥）。 */
  private readonly creatingParents = new Set<string>();
  private readonly instances: TeamInstancePort | null;
  private readonly budgetRef: () => { releaseReservation(id: string): void } | null;
  private readonly isolationRef: NonNullable<TeamServiceOptions["isolation"]>;
  private readonly identity: IdentityService | null;
  private approvalExecutor: TeamServiceOptions["approvalExecutor"];

  constructor(options: TeamServiceOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.dataDir = options.dataDir;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
    this.instances = options.instances ?? null;
    this.budgetRef = options.budget ?? (() => null);
    this.isolationRef = options.isolation ?? (() => null);
    this.identity = options.identity ?? null;
    this.approvalExecutor = options.approvalExecutor;
  }

  /** B11：使命服务建好后补挂审批执行钩子（换绑）。 */
  setApprovalExecutor(fn: TeamServiceOptions["approvalExecutor"]): void {
    this.approvalExecutor = fn;
  }

  /** 这个团队是不是使命的团队（系统通知走不走消息轮次，看这个）。 */
  missionIdOfTeam(teamId: string): string | null {
    const row = this.store.db
      .prepare("SELECT id FROM missions WHERE team_id = ? ORDER BY created_at ASC LIMIT 1")
      .get(teamId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /**
   * B5：按成员规格建会话。带 instance_id 时执行器/槽位/Profile 以实例
   * 为准（规格里写了别的 harness 直接拒，不猜），会话建好立刻绑实例，
   * 钥匙和供应商由轮次准备从凭据库取——成员不再是「建得出来但没钥匙」。
   */
  private async createMemberSession(
    spec: AddTeamMemberBody,
    title: string,
    workspacePath: string | null,
    origin: InternalSessionOrigin,
  ): Promise<{ session: SessionView; instanceId: string | null }> {
    if (spec.instance_id !== undefined) {
      if (this.instances === null) {
        throw invalidTeamState(loc("实例服务没接线，不能按实例建成员", "The instance service isn't wired up, so members can't be created from instances"), loc("这是服务端装配问题", "That's a server assembly problem"));
      }
      const instance = this.instances.getInstance(spec.instance_id);
      if (spec.harness_id !== instance.harness) {
        throw new HttpError(
          ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc(`实例是 ${instance.harness} 的，成员规格却写了 ${spec.harness_id}`, `The instance belongs to ${instance.harness}, but the member spec says ${spec.harness_id}`),
          loc("两者对齐，或者只给 instance_id", "Align the two, or give only instance_id"),
        );
      }
      const session = await this.runtime.createSession(
        {
          harness: instance.harness,
          title,
          harness_slot: instance.slot,
          harness_profile: instance.profile,
          model: spec.model ?? null,
          effort: spec.effort ?? instance.defaults.effort,
          permission_mode: spec.permission_mode ?? instance.defaults.permission_preset,
          workspace_path: workspacePath,
        },
        { ...origin, allowNotConfigured: true },
      );
      try {
        this.instances.bindSession(session.id, instance.id);
        return { session: this.runtime.getSession(session.id), instanceId: instance.id };
      } catch (error) {
        try {
          this.store.deleteSession(session.id);
        } catch {
          // 清理失败不影响原始错误冒泡。
        }
        throw error;
      }
    }
    const session = await this.runtime.createSession(
      {
        harness: spec.harness_id,
        title,
        harness_slot: spec.harness_slot,
        harness_profile: spec.harness_profile,
        model: spec.model,
        effort: spec.effort,
        permission_mode: spec.permission_mode,
        workspace_path: workspacePath,
      },
      origin,
    );
    return { session, instanceId: null };
  }

  subscribe(listener: (event: TeamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 追加事件（seq 自增）并广播；监听器抛错不影响主流程。 */
  emitEvent(teamId: string, type: TeamEventType, rawData: Record<string, unknown>): TeamEvent {
    // C5：团队事件同样先脱敏再落库/广播（消息正文也走这里）。
    const data = redactDeep(rawData) as Record<string, unknown>;
    const row = this.store.appendTeamEvent({
      team_id: teamId,
      ts: this.now(),
      type,
      data_json: JSON.stringify(data),
    });
    const event: TeamEvent = {
      seq: row.seq,
      team_id: row.team_id,
      ts: row.ts,
      type: row.type,
      data,
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 订阅者的问题不应影响主流程。
      }
    }
    return event;
  }

  /** 预检执行器可用性；找不到或跑不了抛对应错误。未验证能进队，警告在界面和派单里给。 */
  private async requireHarness(harnessId: string): Promise<void> {
    const all = await this.runtime.listHarnesses();
    const descriptor = all.find((d) => d.id === harnessId);
    if (descriptor === undefined) {
      throw new HttpError(
        ERROR_CODES.HARNESS_NOT_FOUND,
        loc(`执行器 ${harnessId} 不存在`, `Executor ${harnessId} doesn't exist`),
        loc("查看 /api/v1/harnesses", "See /api/v1/harnesses"),
      );
    }
    if (!honestStateOf(descriptor).runnable) {
      throw unavailableError(descriptor.availability, descriptor.unavailable_reason);
    }
  }

  private requireTeam(teamId: string): TeamRow {
    const row = this.store.getTeam(teamId);
    if (row === undefined) {
      throw teamNotFound(teamId);
    }
    return row;
  }

  private assertTeamMutable(team: TeamRow): void {
    if (team.status === "archived" || team.status === "completed") {
      throw invalidTeamState(loc(`团队已 ${team.status}，不能再修改成员`, `The team is ${team.status}; members can't change any more`), loc("团队归档或完成后成员不可再变更", "Members can't change once a team is archived or done"));
    }
  }

  async createTeam(body: CreateTeamBody): Promise<{ team: Team; members: TeamMember[] }> {
    // 1. 父会话必须存在（不存在时 runtime 抛 SESSION_NOT_FOUND）。
    this.runtime.getSession(body.parent_session_id);

    // 2. 同一父会话只允许一个活动/暂停中的团队。
    if (this.store.activeTeamsForParent(body.parent_session_id).length > 0) {
      throw new HttpError(
        ERROR_CODES.TEAM_ALREADY_ACTIVE,
        loc("该父会话已有活动或暂停中的团队", "That parent session already has an active or paused team"),
        loc("先归档或结束现有团队", "Archive or finish the existing team first"),
      );
    }

    // 3. 名称在团队内唯一。
    const specs = [body.lead, ...(body.members ?? [])];
    const seen = new Set<string>();
    for (const spec of specs) {
      if (seen.has(spec.name)) {
        throw duplicateName(spec.name);
      }
      seen.add(spec.name);
    }

    // 3b. 并发互斥：await 预检/建会话期间同一父会话只允许一个创建在途。
    const parentId = body.parent_session_id;
    if (this.creatingParents.has(parentId)) {
      throw new HttpError(
        ERROR_CODES.TEAM_ALREADY_ACTIVE,
        loc("该父会话已有活动或暂停中的团队", "That parent session already has an active or paused team"),
        loc("先归档或结束现有团队", "Archive or finish the existing team first"),
      );
    }
    this.creatingParents.add(parentId);
    /** 已成功创建的成员会话 id，失败时回滚删除。 */
    const createdSessionIds: string[] = [];
    let teamId = "";
    let memberRows: TeamMemberRow[] = [];
    let dbCommitted = false;
    try {
      // 4. B5 灵魂一条：lead 就是父会话主模型本人，不建新会话。
      // 以前这里给 lead 另开一个会话——用户跟主模型聊了半天，组队后
      // 干活的却是另一个没看过对话的陌生人。Claude Code 官方语义也
      // 是「主会话当 lead，队友是独立会话」（来源见
      // docs/TEAM_TOOLS_B45.md）。lead 规格只剩名字和可写范围有意义；
      // 写了和父会话不一样的 harness 直接拒，不静默忽略。
      const parent = this.store.getSession(body.parent_session_id);
      if (parent === undefined) throw teamNotFound(body.parent_session_id);
      if (body.lead.harness_id !== parent.harness) {
        throw new HttpError(
          ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc(`lead 就是父会话本人（${parent.harness}），不能指定成 ${body.lead.harness_id}`, `The lead is the parent session itself (${parent.harness}) and can't be specified as ${body.lead.harness_id}`),
          loc("想换 lead 的执行器，先在父会话里换；成员可以各自选", "To change the lead's executor, change it in the parent session first; members can each pick their own"),
        );
      }
      const memberSpecs = body.members ?? [];
      const maxMembers = body.max_members ?? 8;
      if (memberSpecs.length + 1 > maxMembers) {
        throw new HttpError(
          ERROR_CODES.TEAM_LIMIT_EXCEEDED,
          loc(`成员数 ${memberSpecs.length + 1} 超过团队上限 ${maxMembers}`, `Member count ${memberSpecs.length + 1} exceeds the team cap ${maxMembers}`),
          loc("调大 max_members，或少建几个", "Raise max_members, or create fewer"),
        );
      }
      for (const spec of memberSpecs) {
        if (spec.instance_id === undefined) await this.requireHarness(spec.harness_id);
      }

      // 5. 只给成员建会话。C7：成员继承父会话的使命归属和工作区。
      // 【接缝5·B11 已定，待青柠确认】lead 行直指父会话，kind 不动：
      // parent_session/lead_chat 的使命 lead 保持 user_chat（用户随时
      // 能跟它说话），derived 和存量使命是 mission_member。判定在
      // scope-binding 按 missions.lead_mode 做，这里不改身份。
      const missionId = parent.mission_id ?? null;
      // B6：项目目录默认继承父会话，明写就用明写的。两边都没有就是
      // 没选项目——记 null，文件任务会被隔离拦下并说清，不装有保护。
      const teamWorkspace = body.workspace_path !== undefined
        ? assertWorkspaceDir(body.workspace_path)
        : (parent.workspace_path ?? null);
      teamId = this.newId();
      const now = this.now();
      const built: Array<{ session: SessionView; instanceId: string | null }> = [];
      for (const spec of memberSpecs) {
        const item = await this.createMemberSession(
          spec,
          `${body.name} · ${spec.name}`,
          assertWorkspaceDir(spec.workspace_path) ?? teamWorkspace,
          missionId !== null ? { missionId, kind: "mission_member" } : { kind: "team_member" },
        );
        createdSessionIds.push(item.session.id);
        built.push(item);
      }

      const teamRow: TeamRow = {
        id: teamId,
        name: body.name,
        parent_session_id: body.parent_session_id,
        status: "active",
        lead_member_id: null,
        max_messages: body.max_messages ?? 500,
        max_members: maxMembers,
        discussion_turn_budget: body.discussion_turn_budget ?? 40,
        discussion_turns_used: 0,
        broadcast_cooldown_seconds: 0,
        closeout_json: null,
        workspace_path: teamWorkspace,
        // D5：和父会话认同一个项目；明写了别的目录就按那个目录归组。
        project_id: teamWorkspace === null ? null
          : teamWorkspace === parent.workspace_path && parent.project_id ? parent.project_id
          : ensureProject(this.store, teamWorkspace)?.id ?? null,
        created_at: now,
        updated_at: now,
      };

      const leadScope = normalizeScope(body.lead.writable_scope);
      const leadRow: TeamMemberRow = {
        id: this.newId(),
        team_id: teamId,
        name: body.lead.name,
        role: "lead",
        harness_id: parent.harness,
        harness_slot: parent.harness_slot,
        harness_profile: parent.harness_profile,
        model: parent.model,
        effort: parent.effort,
        permission_mode: parent.permission_mode,
        writable_scope_json: leadScope === null ? null : JSON.stringify(leadScope),
        status: "idle",
        session_id: parent.id,
        last_error_json: null,
        instance_id: this.instances?.instanceForSession(parent.id) ?? null,
        workspace_path: assertWorkspaceDir(body.lead.workspace_path),
        removed_at: null,
        last_seen_at: now,
        created_at: now,
        updated_at: now,
      };
      memberRows = [
        leadRow,
        ...memberSpecs.map((spec, index) => {
          const { session, instanceId } = built[index] as { session: SessionView; instanceId: string | null };
          const scope = normalizeScope(spec.writable_scope);
          return {
            id: this.newId(),
            team_id: teamId,
            name: spec.name,
            role: "member",
            harness_id: spec.harness_id,
            harness_slot: session.harness_slot,
            harness_profile: session.harness_profile,
            model: session.model,
            effort: session.effort,
            permission_mode: session.permission_mode,
            writable_scope_json: scope === null ? null : JSON.stringify(scope),
            status: "idle",
            session_id: session.id,
            last_error_json: null,
            instance_id: instanceId,
            workspace_path: assertWorkspaceDir(spec.workspace_path),
            removed_at: null,
            last_seen_at: null,
            created_at: now,
            updated_at: now,
          } satisfies TeamMemberRow;
        }),
      ];

      const leadMemberId = (memberRows[0] as TeamMemberRow).id;

      try {
        this.store.transaction(() => {
          this.store.insertTeam(teamRow);
          for (const row of memberRows) {
            this.store.insertTeamMember(row);
          }
          this.store.updateTeam(teamId, { lead_member_id: leadMemberId });
        });
      } catch (error) {
        // B4：数据库条件唯一约束兜底双进程竞态，翻成用户看得懂的错。
        if (error instanceof Error && /UNIQUE|teams_one_active/.test(error.message)) {
          throw new HttpError(
            ERROR_CODES.TEAM_ALREADY_ACTIVE,
            loc("该父会话已有活动或暂停中的团队", "That parent session already has an active or paused team"),
            loc("先归档或结束现有团队", "Archive or finish the existing team first"),
          );
        }
        throw error;
      }
      dbCommitted = true;

      const latestTeam = this.requireTeam(teamId);
      this.emitEvent(teamId, "team.created", { team: teamView(latestTeam) });
      const views = memberRows.map((row) => memberView(this.store.getTeamMember(row.id) ?? row));
      const tsIssued = this.now();
      for (const row of memberRows) {
        const role = (row.role === "lead" ? "lead" : "member") as TeamMemberRole;
        const { identity: issued } = this.identity
          ? this.identity.issueTeamIdentity(teamId, row.id, role)
          : issueTeamIdentityRecord(this.store, teamId, row.id, role, tsIssued);
        this.emitEvent(teamId, "team.identity_issued", { identity: issued });
      }
      for (const view of views) {
        this.emitEvent(teamId, "member.created", { member: view });
      }

      return { team: teamView(this.requireTeam(teamId)), members: views };
    } catch (error) {
      // 中途失败：若事务已提交但后续发证/发事件出错，一并回滚团队与成员行，避免留死锁活跃团队。
      if (dbCommitted) {
        try {
          this.store.transaction(() => {
            for (const row of memberRows) {
              this.store.db.prepare("DELETE FROM identity_credentials WHERE principal_kind = ? AND principal_id = ?")
                .run(TEAM_IDENTITY_PRINCIPAL_KIND, teamIdentityPrincipalId(teamId, row.id));
            }
            this.store.db.prepare("DELETE FROM team_events WHERE team_id = ?").run(teamId);
            this.store.db.prepare("DELETE FROM team_members WHERE team_id = ?").run(teamId);
            this.store.db.prepare("DELETE FROM teams WHERE id = ?").run(teamId);
          });
        } catch {
          // 尽力回滚不影响原始错误冒泡。
        }
      }
      // 删除本次已建但未挂到团队上的会话，避免留孤儿。
      for (const sid of createdSessionIds) {
        try {
          this.store.deleteSession(sid);
        } catch {
          // 单个清理失败不影响原始错误冒泡。
        }
      }
      throw error;
    } finally {
      this.creatingParents.delete(parentId);
    }
  }

  listTeams(parentSessionId?: string): Team[] {
    const counts = new Map((this.store.db.prepare(
      "SELECT team_id, COUNT(*) AS n FROM team_members WHERE removed_at IS NULL GROUP BY team_id",
    ).all() as unknown as { team_id: string; n: number }[]).map((r) => [r.team_id, r.n]));
    return this.store.listTeams(parentSessionId).map((row) => ({ ...teamView(row), member_count: counts.get(row.id) ?? 0 }));
  }

  getTeamDetail(teamId: string): { team: Team; members: TeamMember[]; tasks: TeamTask[] } {
    const row = this.requireTeam(teamId);
    return {
      team: teamView(row),
      members: this.store.listTeamMembers(teamId).map(memberView),
      tasks: this.store.listTeamTasks(teamId).map(taskView),
    };
  }

  listTasks(teamId: string): TeamTask[] {
    this.requireTeam(teamId);
    return this.store.listTeamTasks(teamId).map(taskView);
  }

  async addMember(
    teamId: string,
    spec: AddTeamMemberBody,
    opts: { bypassLimit?: boolean } = {},
  ): Promise<TeamMember> {
    const team = this.requireTeam(teamId);
    this.assertTeamMutable(team);
    const active = this.store.listTeamMembers(teamId).filter((m) => !m.removed_at);
    if (opts.bypassLimit !== true && active.length >= (team.max_members ?? 8)) {
      throw new HttpError(
        ERROR_CODES.TEAM_LIMIT_EXCEEDED,
        loc(`团队成员已达上限（${team.max_members ?? 8}）`, `The team has reached its member cap (${team.max_members ?? 8})`),
        loc("在团队设置里调大 max_members，或先移除不用的成员", "Raise max_members in the team settings, or remove members you don't use first"),
      );
    }

    if (this.store.findTeamMemberByName(teamId, spec.name) !== undefined) {
      throw duplicateName(spec.name);
    }

    if (spec.instance_id === undefined) await this.requireHarness(spec.harness_id);

    // C7：这个团队是某个使命的团队时，新成员一出生就带使命归属；
    // 工作区跟父会话走，项目绑定才认得准。
    const missionRow = this.store.db
      .prepare("SELECT id FROM missions WHERE team_id = ? ORDER BY created_at ASC LIMIT 1")
      .get(teamId) as { id: string } | undefined;
    const parent = this.store.getSession(team.parent_session_id);
    const missionId = missionRow?.id ?? parent?.mission_id ?? null;
    const { session, instanceId } = await this.createMemberSession(
      spec,
      `${team.name} · ${spec.name}`,
      assertWorkspaceDir(spec.workspace_path) ?? team.workspace_path ?? parent?.workspace_path ?? null,
      missionId !== null ? { missionId, kind: "mission_member" } : { kind: "team_member" },
    );

    let memberIdInserted: string | null = null;
    try {
      // await 期间团队可能被归档或并发加人，落库前复查可变态、上限和重名。
      const latestTeam = this.requireTeam(teamId);
      this.assertTeamMutable(latestTeam);
      const latestActive = this.store.listTeamMembers(teamId).filter((m) => !m.removed_at);
      if (opts.bypassLimit !== true && latestActive.length >= (latestTeam.max_members ?? 8)) {
        throw new HttpError(
          ERROR_CODES.TEAM_LIMIT_EXCEEDED,
          loc(`团队成员已达上限（${latestTeam.max_members ?? 8}）`, `The team has reached its member cap (${latestTeam.max_members ?? 8})`),
          loc("在团队设置里调大 max_members，或先移除不用的成员", "Raise max_members in the team settings, or remove members you don't use first"),
        );
      }
      if (this.store.findTeamMemberByName(teamId, spec.name) !== undefined) {
        throw duplicateName(spec.name);
      }
      const now = this.now();
      const scope = normalizeScope(spec.writable_scope);
      const row: TeamMemberRow = {
        id: this.newId(),
        team_id: teamId,
        name: spec.name,
        role: "member",
        harness_id: spec.harness_id,
        harness_slot: session.harness_slot,
        harness_profile: session.harness_profile,
        model: session.model,
        effort: session.effort,
        permission_mode: session.permission_mode,
        writable_scope_json: scope === null ? null : JSON.stringify(scope),
        status: latestTeam.status === "paused" ? "suspended" : "idle",
        session_id: session.id,
        last_error_json: null,
        instance_id: instanceId,
        workspace_path: assertWorkspaceDir(spec.workspace_path),
        removed_at: null,
        last_seen_at: null,
        created_at: now,
        updated_at: now,
      };
      try {
        this.store.insertTeamMember(row);
      } catch (err) {
        if (err instanceof Error && /UNIQUE/i.test(err.message)) {
          throw duplicateName(spec.name);
        }
        throw err;
      }
      memberIdInserted = row.id;

      const { identity: issued } = this.identity
        ? this.identity.issueTeamIdentity(teamId, row.id, "member")
        : issueTeamIdentityRecord(this.store, teamId, row.id, "member", now);
      const view = memberView(this.store.getTeamMember(row.id) ?? row);
      this.emitEvent(teamId, "team.identity_issued", { identity: issued });
      this.emitEvent(teamId, "member.created", { member: view });
      return view;
    } catch (error) {
      // 若成员行已写入但后续发证/发事件出错，一并清掉成员行和凭据，避免留悬挂成员。
      if (memberIdInserted !== null) {
        try {
          this.store.transaction(() => {
            this.store.db.prepare("DELETE FROM identity_credentials WHERE principal_kind = ? AND principal_id = ?")
              .run(TEAM_IDENTITY_PRINCIPAL_KIND, teamIdentityPrincipalId(teamId, memberIdInserted!));
            this.store.db.prepare("DELETE FROM team_members WHERE id = ?").run(memberIdInserted!);
          });
        } catch {
          // 清理失败不影响原始错误冒泡。
        }
      }
      // 成员行没落库/已回滚：删除刚建的会话，避免留孤儿。
      try {
        this.store.deleteSession(session.id);
      } catch {
        // 单个清理失败不影响原始错误冒泡。
      }
      throw error;
    }
  }

  async patchMember(teamId: string, memberId: string, patch: PatchTeamMemberBody): Promise<TeamMember> {
    const team = this.requireTeam(teamId);
    const member = this.store.getTeamMember(memberId);
    if (member === undefined || member.team_id !== teamId) {
      throw memberNotFound(memberId);
    }
    this.assertTeamMutable(team);

    const columns: Partial<Omit<TeamMemberRow, "id" | "team_id" | "created_at">> = {};

    if (patch.name !== undefined && patch.name !== member.name) {
      const existing = this.store.findTeamMemberByName(teamId, patch.name);
      if (existing !== undefined && existing.id !== memberId) {
        throw duplicateName(patch.name);
      }
      columns.name = patch.name;
    }

    const sessionFields =
      patch.harness_id !== undefined ||
      patch.harness_slot !== undefined ||
      patch.harness_profile !== undefined ||
      patch.model !== undefined ||
      patch.effort !== undefined ||
      patch.permission_mode !== undefined;

    if (sessionFields) {
      if (member.role === "lead") {
        throw invalidTeamState(
          loc("lead 就是父会话本人，不能通过团队接口改它的执行器/模型/权限", "The lead is the parent session itself; its executor, model, or permission preset can't be changed through the team API"),
          loc("请直接修改父会话设置", "Edit the parent session settings directly"),
        );
      }
      if (patch.harness_id !== undefined && patch.harness_id !== member.harness_id) {
        const session = this.runtime.getSession(member.session_id);
        // 锁的时机改到了拿到原生 ID / 轮次成功（BUG-A3-4），所以正在跑
        // 但还没锁的会话也要拦在这里，不然会先撞上新家的登录检查，
        // 报错指错方向。
        if (session.harness_locked || session.status === "running") {
          throw invalidTeamState(loc("成员会话已开始使用，不能更换执行器", "The member session is already in use; its executor can't change"), loc("新建成员代替", "Create a new member instead"));
        }
        await this.requireHarness(patch.harness_id);
      }

      const sessionPatch: PatchSessionInput = {};
      if (patch.harness_id !== undefined) {
        sessionPatch.harness = patch.harness_id;
      }
      if (patch.harness_slot !== undefined) {
        sessionPatch.harness_slot = patch.harness_slot;
      }
      if (patch.harness_profile !== undefined) {
        sessionPatch.harness_profile = patch.harness_profile;
      }
      if (patch.model !== undefined) {
        sessionPatch.model = patch.model;
      }
      if (patch.effort !== undefined) {
        sessionPatch.effort = patch.effort;
      }
      if (patch.permission_mode !== undefined) {
        sessionPatch.permission_mode = patch.permission_mode;
      }

      if (Object.keys(sessionPatch).length > 0) {
        const updated = await this.runtime.patchSession(member.session_id, sessionPatch);
        columns.harness_id = patch.harness_id ?? member.harness_id;
        columns.harness_slot = updated.harness_slot;
        columns.harness_profile = updated.harness_profile;
        columns.model = updated.model;
        columns.effort = updated.effort;
        columns.permission_mode = updated.permission_mode;
      }
    }

    if (patch.writable_scope !== undefined) {
      const scope = normalizeScope(patch.writable_scope);
      columns.writable_scope_json = scope === null ? null : JSON.stringify(scope);
    }
    if (patch.workspace_path !== undefined) {
      columns.workspace_path = assertWorkspaceDir(patch.workspace_path);
    }

    columns.updated_at = this.now();
    this.store.updateTeamMember(memberId, columns);

    const latest = this.store.getTeamMember(memberId) ?? member;
    const view = memberView(latest);
    this.emitEvent(teamId, "member.updated", { member: view });
    return view;
  }

  /** 校验团队存在且 parent_session_id 一致。 */
  assertParent(teamId: string, parentSessionId: string): Team {
    const row = this.requireTeam(teamId);
    if (row.parent_session_id !== parentSessionId) {
      throw new HttpError(
        ERROR_CODES.TEAM_PARENT_MISMATCH,
        loc("父会话不一致", "Parent session mismatch"),
        loc("请求里的 parent_session_id 与团队所属父会话不符", "The parent_session_id in the request doesn't match the team's parent session"),
      );
    }
    return teamView(row);
  }

  /** 校验任务存在且属于该团队。 */
  private requireTask(teamId: string, taskId: string): TeamTaskRow {
    const task = this.store.getTeamTask(taskId);
    if (task === undefined || task.team_id !== teamId) {
      throw taskNotFound(taskId);
    }
    return task;
  }

  private requireMemberOfTeam(teamId: string, memberId: string): TeamMemberRow {
    const member = this.store.getTeamMember(memberId);
    if (member === undefined || member.team_id !== teamId) {
      throw memberNotFound(memberId);
    }
    return member;
  }

  private assertTaskMutable(task: TeamTaskRow): void {
    if (task.status === "succeeded" || task.status === "cancelled") {
      throw invalidTeamState(loc(`任务已 ${task.status}，不能再修改`, `The task is ${task.status} and can't be edited`), loc("终态任务不可再变更", "Tasks in a final state can't change"));
    }
    if (task.status === "failed") {
      throw invalidTeamState(loc("任务已失败，先走裁决（重试/改派/放弃）", "The task failed; adjudicate first (retry / reassign / abandon)"), loc("裁决会保留 attempt 历史并给新 attempt", "Adjudication keeps the attempt history and gives a new attempt"));
    }
  }

  /**
   * B4：所有任务状态迁移的唯一入口。先过状态机表，再带前置状态做
   * 条件 UPDATE 并查影响行数——迟到收尾撞上取消时条件不成立，任务
   * 保持 cancelled，不被复活。返回 null = 没迁成（状态已经变了）。
   */
  transitionTask(
    teamId: string,
    taskId: string,
    to: TeamTaskStatus,
    extra: Partial<Omit<TeamTaskRow, "id" | "team_id" | "created_at" | "status">> = {},
    opts: { from?: readonly TeamTaskStatus[]; silent?: boolean } = {},
  ): TeamTaskRow | null {
    const task = this.store.getTeamTask(taskId);
    if (task === undefined || task.team_id !== teamId) return null;
    const from = task.status as TeamTaskStatus;
    if (opts.from !== undefined && !opts.from.includes(from)) return null;
    if (from === to) {
      if (Object.keys(extra).length > 0) {
        const ok = this.store.transitionTeamTask(taskId, opts.from ?? [from], { ...extra, updated_at: this.now() });
        if (!ok) return null;
      }
      return this.store.getTeamTask(taskId) ?? task;
    }
    try {
      assertTransition(from, to);
    } catch {
      return null;
    }
    const allowed = opts.from ?? [from];
    const ok = this.store.transitionTeamTask(taskId, allowed, {
      ...extra,
      status: to,
      updated_at: this.now(),
    });
    if (!ok) return null;
    const latest = this.store.getTeamTask(taskId) ?? task;
    if (opts.silent !== true) {
      this.emitEvent(teamId, "task.status", { task: taskView(latest), from, to });
    }
    if (to === "succeeded") this.unblockDependents(teamId);
    if (to === "failed" || to === "cancelled") this.propagateFailure(teamId, latest);
    return latest;
  }

  /** 依赖全成功了就解锁；顺手清掉过期的阻塞原因。 */
  unblockDependents(teamId: string): void {
    const tasks = this.store.listTeamTasks(teamId).map(taskView);
    for (const id of computeUnblocked(tasks)) {
      const row = this.store.getTeamTask(id);
      if (row === undefined || row.status !== "blocked") continue;
      this.store.transitionTeamTask(id, ["blocked"], {
        status: "ready",
        status_reason: null,
        updated_at: this.now(),
      });
      const latest = this.store.getTeamTask(id);
      if (latest !== undefined && latest.status === "ready") {
        this.emitEvent(teamId, "task.status", { task: taskView(latest), from: "blocked", to: "ready" });
      }
    }
  }

  /**
   * B4：前置失败传播。下游不再蒙在鼓里停在 blocked——原因写清谁失败
   * 了，lead 收到系统通知（普通团队；使命团队的结果回流归 B12，
   * 这里只发事件，不在周期外唤醒使命 lead）。
   */
  propagateFailure(teamId: string, failedTask?: TeamTaskRow): void {
    const tasks = this.store.listTeamTasks(teamId);
    const reasons = computeFailureBlocked(tasks.map(taskView));
    const changed: string[] = [];
    for (const [id, reason] of reasons) {
      const row = tasks.find((t) => t.id === id);
      if (row === undefined) continue;
      if (row.status === "ready" || row.status === "pending") {
        if (this.store.transitionTeamTask(id, [row.status], { status: "blocked", status_reason: reason, updated_at: this.now() })) {
          changed.push(id);
          const latest = this.store.getTeamTask(id) ?? row;
          this.emitEvent(teamId, "task.status", { task: taskView(latest), from: row.status, to: "blocked" });
        }
      } else if (row.status === "blocked" && row.status_reason !== reason) {
        this.store.updateTeamTask(id, { status_reason: reason, updated_at: this.now() });
        changed.push(id);
        const latest = this.store.getTeamTask(id) ?? row;
        this.emitEvent(teamId, "task.updated", { task: taskView(latest) });
      }
    }
    if (failedTask !== undefined && this.missionIdOfTeam(teamId) === null) {
      const downstream = changed
        .map((id) => this.store.getTeamTask(id)?.title)
        .filter(Boolean)
        .join("、");
      this.notifyLead(
        teamId,
        `任务「${failedTask.title}」已${failedTask.status === "cancelled" ? "取消" : "失败"}` +
          (failedTask.status_reason ? `：${failedTask.status_reason}` : "") +
          (downstream ? `。下游被阻塞：${downstream}。` : "。") +
          "请决定重试、改派还是放弃（nexus_team_adjudicate_task），或先告诉用户。",
        `system:task-${failedTask.id}-${failedTask.status}-${failedTask.attempt_count}`,
      );
    }
  }

  /** 系统通知给 lead（幂等键防重；团队不可用时静默放弃，事件已经记了）。 */
  notifyLead(teamId: string, body: string, idempotencyKey: string): void {
    try {
      const team = this.store.getTeam(teamId);
      if (team === undefined || team.status !== "active" || team.lead_member_id === null) return;
      this.sendSystemMessage(teamId, team.lead_member_id, body, idempotencyKey);
    } catch {
      // 消息上限之类不该拖垮状态迁移本身；事件流里有事实。
    }
  }


  /**
   * B7：验收命令谁批准。命令是任意执行面，所以分三路——主人面写下的
   * 直接生效并记住；项目里以前批准记住的，模型再提也不用重复问；
   * 模型提的新命令进审批收件箱，批了任务才启动。文件/产物检查不是
   * 执行面，不用批。
   */
  private acceptanceApproval(
    teamId: string,
    checks: AcceptanceCheck[],
    source: "user" | "model",
  ): { approved: boolean; unapprovedCommands: string[] } {
    const commands = checks.filter((c) => c.kind === "command").map((c) => (c as { command: string }).command);
    if (commands.length === 0) return { approved: true, unapprovedCommands: [] };
    const workspace = this.isolationRef()?.mainWorkspaceOf(teamId)
      ?? this.store.getTeam(teamId)?.workspace_path ?? null;
    if (source === "user") {
      if (workspace) this.rememberAcceptanceCommands(workspace, checks, "user");
      return { approved: true, unapprovedCommands: [] };
    }
    if (!workspace) return { approved: false, unapprovedCommands: commands };
    const known = new Set(
      (this.store.db.prepare("SELECT command FROM workspace_acceptance_commands WHERE workspace_path = ?")
        .all(workspace) as unknown as Array<{ command: string }>).map((r) => r.command),
    );
    const unapproved = commands.filter((c) => !known.has(c));
    return { approved: unapproved.length === 0, unapprovedCommands: unapproved };
  }

  rememberAcceptanceCommands(workspace: string, checks: AcceptanceCheck[], by: string): void {
    for (const check of checks) {
      if (check.kind !== "command") continue;
      this.store.db.prepare(
        `INSERT INTO workspace_acceptance_commands (workspace_path, command, label, approved_by, last_used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_path, command) DO UPDATE SET last_used_at = excluded.last_used_at`,
      ).run(workspace, check.command, check.label ?? null, by, this.now(), this.now());
    }
  }

  /** 项目记住的常用验收命令（界面和 lead 都能看，提议时优先用这些）。 */
  listAcceptanceCommands(teamId: string): Array<Record<string, unknown>> {
    this.requireTeam(teamId);
    const workspace = this.isolationRef()?.mainWorkspaceOf(teamId)
      ?? this.store.getTeam(teamId)?.workspace_path ?? null;
    if (!workspace) return [];
    return this.store.db
      .prepare("SELECT workspace_path, command, label, approved_by, last_used_at, created_at FROM workspace_acceptance_commands WHERE workspace_path = ? ORDER BY last_used_at DESC")
      .all(workspace) as unknown as Array<Record<string, unknown>>;
  }

  /** 新建任务（04b）：依赖规整 + 环检测 + 初始状态推导。 */
  createTask(
    teamId: string,
    body: CreateTeamTaskBody,
    opts: { createdByMemberId?: string | null; checksSource?: "user" | "model" } = {},
  ): TeamTask {
    const team = this.requireTeam(teamId);
    if (team.status === "archived" || team.status === "completed") {
      throw invalidTeamState(loc(`团队已 ${team.status}，不能再新建任务`, `The team is ${team.status}; new tasks can't be created`), loc("团队归档或完成后任务不可再变更", "Tasks can't change once a team is archived or done"));
    }

    const taskId = this.newId();
    const now = this.now();
    const existing = this.store.listTeamTasks(teamId);

    if (body.assignee_member_id !== undefined && body.assignee_member_id !== null) {
      this.requireMemberOfTeam(teamId, body.assignee_member_id);
    }

    const deps = normalizeDependsOn(body.depends_on, taskId, existing.map((t) => t.id));

    const edges: Record<string, readonly string[]> = {};
    for (const t of existing) {
      const parsed = parseJsonOrNull(t.depends_on_json);
      edges[t.id] = Array.isArray(parsed) ? (parsed as string[]) : [];
    }
    edges[taskId] = deps;
    assertAcyclic(edges);

    const status = deriveInitialStatus(
      deps,
      Object.fromEntries(existing.map((t) => [t.id, t.status as TeamTaskStatus])),
    );

    const scope = normalizeScope(body.writable_scope);
    const artifacts = normalizeArtifacts(body.artifacts);
    const acceptance = this.acceptanceApproval(teamId, body.acceptance_checks ?? [], opts.checksSource ?? "user");

    // M4：未显式传 auto_dispatch 时取团队策略默认值。
    const policyAuto = this.store.getTeamPolicy(teamId)?.default_auto_dispatch === 1;
    const autoDispatch = body.auto_dispatch ?? policyAuto;

    const row: TeamTaskRow = {
      id: taskId,
      team_id: teamId,
      title: body.title,
      description: body.description,
      acceptance: body.acceptance ?? null,
      assignee_member_id: body.assignee_member_id ?? null,
      status,
      priority: body.priority ?? 50,
      depends_on_json: JSON.stringify(deps),
      writable_scope_json: scope === null ? null : JSON.stringify(scope),
      artifacts_json: JSON.stringify(artifacts),
      max_attempts: body.max_attempts ?? 3,
      attempt_count: 0,
      result_summary: null,
      created_by_member_id: opts.createdByMemberId ?? null,
      created_at: now,
      updated_at: now,
      started_at: null,
      ended_at: null,
      auto_dispatch: autoDispatch ? 1 : 0,
      task_kind: body.task_kind ?? "work",
      acceptance_checks_json: JSON.stringify(body.acceptance_checks ?? []),
      acceptance_commands_approved: acceptance.approved ? 1 : 0,
      include_dirty_workspace: body.include_dirty_workspace === true ? 1 : 0,
      rework_count: 0,
      gate_pending: 0,
      budget_tokens: body.budget_tokens ?? null,
      assignment_locked: opts.createdByMemberId == null && body.assignee_member_id ? 1 : 0,
      dispatch_contract_json: null,
    };
    const failure = computeFailureBlocked([
      ...existing.map(taskView),
      { ...taskView(row), status },
    ]).get(taskId);
    if (failure !== undefined) row.status_reason = failure;
    this.store.insertTeamTask(row);
    const view = taskView(this.store.getTeamTask(taskId) ?? row);
    this.emitEvent(teamId, "task.created", { task: view });
    if (!acceptance.approved) {
      // 模型提的新验收命令：任务先建好但不启动，用户在收件箱里看
      // 清楚要跑什么再批。批了就记住，这个项目以后不用重复问。
      this.requestApproval(teamId, "acceptance_checks", opts.createdByMemberId ?? null,
        { task_id: taskId, commands: acceptance.unapprovedCommands },
        localized(loc(`任务「${body.title}」的验收要在隔离区真跑这些命令：${acceptance.unapprovedCommands.map((c) => `\`${c}\``).join("、")}。批准后任务才启动，命令会记进这个项目的常用验收。`, `Acceptance for “${body.title}” will really run these commands in the isolation: ${acceptance.unapprovedCommands.map((c) => `\`${c}\``).join(", ")}. The task only starts after you approve, and the commands get recorded as this project's usual acceptance.`)));
    }
    return view;
  }

  /** 更新任务（04b）：字段更新 + 依赖变更时重算状态。 */
  updateTask(teamId: string, taskId: string, patch: PatchTeamTaskBody): TeamTask {
    this.requireTeam(teamId);
    const task = this.requireTask(teamId, taskId);
    this.assertTaskMutable(task);

    const now = this.now();
    const columns: Partial<Omit<TeamTaskRow, "id" | "team_id" | "created_at">> = {};
    const oldStatus = task.status as TeamTaskStatus;
    let newStatus: TeamTaskStatus | null = null;
    // B4：running 任务字段冻结。中途改负责人/依赖/可写范围，执行中的
    // 隔离和账本会对不上；要改先取消或等它结束再裁决。
    if (
      oldStatus === "running" &&
      (patch.assignee_member_id !== undefined ||
        patch.depends_on !== undefined ||
        patch.writable_scope !== undefined ||
        patch.acceptance_checks !== undefined)
    ) {
      throw invalidTeamState(
        loc("任务正在运行，负责人、依赖和可写范围不能中途改", "The task is running; its owner, dependencies and writable scope can't change mid-flight"),
        loc("先取消任务，或者等这一轮结束", "Cancel the task first, or wait for this turn to end"),
      );
    }

    if (patch.assignee_member_id !== undefined) {
      if (patch.assignee_member_id === null) {
        columns.assignee_member_id = null;
      } else {
        this.requireMemberOfTeam(teamId, patch.assignee_member_id);
        columns.assignee_member_id = patch.assignee_member_id;
      }
    }

    if (patch.depends_on !== undefined) {
      const others = this.store.listTeamTasks(teamId).filter((t) => t.id !== taskId);
      const deps = normalizeDependsOn(patch.depends_on, taskId, others.map((t) => t.id));

      const edges: Record<string, readonly string[]> = {};
      for (const t of others) {
        const parsed = parseJsonOrNull(t.depends_on_json);
        edges[t.id] = Array.isArray(parsed) ? (parsed as string[]) : [];
      }
      edges[taskId] = deps;
      assertAcyclic(edges);

      columns.depends_on_json = JSON.stringify(deps);

      if (oldStatus === "pending" || oldStatus === "blocked" || oldStatus === "ready") {
        const derived = deriveInitialStatus(
          deps,
          Object.fromEntries(others.map((t) => [t.id, t.status as TeamTaskStatus])),
        );
        if (derived !== oldStatus) {
          newStatus = derived;
          columns.status = derived;
        }
        if (derived === "blocked") {
          const projected = [...others, { ...task, depends_on_json: JSON.stringify(deps), status: derived }].map(taskView);
          const failureReason = computeFailureBlocked(projected).get(taskId);
          columns.status_reason = failureReason ?? null;
        } else if (oldStatus === "blocked") {
          columns.status_reason = null;
        }
      }
    }

    if (patch.title !== undefined) {
      columns.title = patch.title;
    }
    if (patch.description !== undefined) {
      columns.description = patch.description;
    }
    if (patch.acceptance !== undefined) {
      columns.acceptance = patch.acceptance;
    }
    if (patch.priority !== undefined) {
      columns.priority = patch.priority;
    }
    if (patch.max_attempts !== undefined) {
      columns.max_attempts = patch.max_attempts;
    }
    if (patch.writable_scope !== undefined) {
      const scope = normalizeScope(patch.writable_scope);
      columns.writable_scope_json = scope === null ? null : JSON.stringify(scope);
    }
    if (patch.auto_dispatch !== undefined) {
      columns.auto_dispatch = patch.auto_dispatch ? 1 : 0;
    }
    if (patch.task_kind !== undefined) columns.task_kind = patch.task_kind;
    if (patch.include_dirty_workspace !== undefined) {
      columns.include_dirty_workspace = patch.include_dirty_workspace ? 1 : 0;
    }
    if (patch.acceptance_checks !== undefined) {
      // 主人面改验收：命令就是用户写下的，直接生效并记住。
      columns.acceptance_checks_json = JSON.stringify(patch.acceptance_checks);
      columns.acceptance_commands_approved = this.acceptanceApproval(teamId, patch.acceptance_checks, "user").approved ? 1 : 0;
    }

    columns.updated_at = now;
    if (newStatus !== null) {
      assertTransition(oldStatus, newStatus);
      const { status: _s, ...rest } = columns;
      const moved = this.store.transitionTeamTask(taskId, [oldStatus], { ...rest, status: newStatus });
      if (!moved) {
        throw invalidTeamState(loc("任务状态刚被别人改了", "Someone else just changed this task's state"), loc("刷新后按当前状态重试", "Refresh and retry against the current state"));
      }
    } else {
      // 非状态字段也带上读到的状态做条件，别盖掉并发迁移。
      const ok = this.store.transitionTeamTask(taskId, [oldStatus], columns);
      if (!ok) throw invalidTeamState(loc("任务状态刚被别人改了", "Someone else just changed this task's state"), loc("刷新后按当前状态重试", "Refresh and retry against the current state"));
    }

    const latest = this.store.getTeamTask(taskId) ?? task;
    const view = taskView(latest);
    this.emitEvent(teamId, "task.updated", { task: view });
    if (newStatus !== null) {
      this.emitEvent(teamId, "task.status", { task: view, from: oldStatus, to: newStatus });
    }
    return view;
  }

  /** 取消任务（04b）：先取消活动尝试，再把任务置为 cancelled。 */
  async cancelTask(teamId: string, taskId: string): Promise<TeamTask> {
    this.requireTeam(teamId);
    const task = this.requireTask(teamId, taskId);
    this.assertTaskMutable(task);

    const now = this.now();
    const active = this.store
      .listTeamAttemptsByStatus(teamId, ["queued", "starting", "running"])
      .filter((a) => a.task_id === taskId);
    for (const attempt of active) {
      try {
        await this.runtime.cancel(attempt.session_id);
      } catch {
        // 会话可能已不在运行，忽略。
      }
      const updated = this.store.transitionTeamAttempt(
        attempt.id,
        ["queued", "starting", "running"],
        { status: "cancelled", ended_at: now },
      );
      if (updated) {
        this.emitEvent(teamId, "attempt.status", {
          attempt_id: attempt.id,
          task_id: taskId,
          member_id: attempt.member_id,
          status: "cancelled",
        });
      }
    }

    // 条件迁移：await 取消期间任务可能已经成功，那就不许再改成 cancelled。
    const moved = this.transitionTask(teamId, taskId, "cancelled", {
      ended_at: now,
      status_reason: "用户或 lead 取消",
    });
    const latest = moved ?? this.store.getTeamTask(taskId) ?? task;
    return taskView(latest);
  }

  // ───────────────────────── 04c：消息 / 收件箱 / 生命周期 ─────────────────────────

  /** 成员必须存在且属于该团队，否则 TEAM_MEMBER_NOT_FOUND。 */
  private requireMember(teamId: string, memberId: string): TeamMemberRow {
    const member = this.store.getTeamMember(memberId);
    if (member === undefined || member.team_id !== teamId) {
      throw memberNotFound(memberId);
    }
    return member;
  }

  /** 团队存在且未归档/未完成。 */
  private requireMutableTeam(teamId: string): TeamRow {
    const team = this.requireTeam(teamId);
    if (team.status === "archived" || team.status === "completed") {
      throw invalidTeamState(loc(`团队已 ${team.status}，不能再变更`, `The team is ${team.status} and can't change`), loc("团队归档或完成后不可再变更", "Archived or done teams can't change"));
    }
    return team;
  }

  /**
   * B4：数据库是信箱唯一事实源，文件是可重建的投影。
   *
   * 顺序反过来了：先在事务里写消息行和投递行，再写文件。文件写失败
   * 或日后被人改坏，模型看到的发送者和正文都以数据库为准（worker
   * 投递时核对，repair 据数据库重建）。以前先写文件、worker 读文件
   * 拼提示词——改一个合 schema 的文件就能冒充别的成员说话，这是身份
   * 问题，不是数据损坏。
   */
  private deliverMessage(
    team: TeamRow,
    from: TeamMemberRow,
    kind: TeamMessageKind,
    to: TeamMemberRow | null,
    body: string,
    opts: {
      clientMessageId: string | null;
      inReplyTo: string | null;
      autoReply: boolean;
      senderKind?: "member" | "system" | "user";
      /** 介入记录之类：消息已经在轮次里了，投递直接 delivered+确认。 */
      alreadyDeliveredTurnId?: string;
    },
  ): { message: TeamMessage; deliveries: TeamDelivery[] } {
    const teamId = team.id;
    const recipients = (
      kind === "dm"
        ? [to as TeamMemberRow]
        : this.store.listTeamMembers(teamId).filter((m) => m.id !== from.id)
    ).filter((m) => !m.removed_at);

    const messageId = this.newId();
    const now = this.now();
    const senderKind = opts.senderKind ?? "member";
    let identitySource: TeamMessageRow["identity_source"] = "system";
    let identityCredentialId: string | null = null;
    let identityFingerprint: string | null = null;
    let identityDigest: string | null = null;
    if (senderKind === "user") {
      identitySource = "owner";
      identityDigest = computeTeamMessageDigest({
        credentialId: "owner",
        teamId,
        fromMemberId: from.id,
        kind,
        toMemberId: kind === "dm" ? (to as TeamMemberRow).id : null,
        body,
        createdAt: now,
      });
    } else if (senderKind === "system") {
      identitySource = "system";
      identityDigest = computeTeamMessageDigest({
        credentialId: "system",
        teamId,
        fromMemberId: from.id,
        kind,
        toMemberId: kind === "dm" ? (to as TeamMemberRow).id : null,
        body,
        createdAt: now,
      });
    } else {
      const role = (from.role === "lead" ? "lead" : "member") as TeamMemberRole;
      const ident = this.identity
        ? this.identity.ensureTeamIdentity(teamId, from.id, role)
        : ensureTeamIdentityRecord(this.store, teamId, from.id, role, now);
      identitySource = "nexuscore_team_identity";
      identityCredentialId = ident.credential_id;
      identityFingerprint = ident.fingerprint;
      identityDigest = computeTeamMessageDigest({
        credentialId: ident.credential_id,
        teamId,
        fromMemberId: from.id,
        kind,
        toMemberId: kind === "dm" ? (to as TeamMemberRow).id : null,
        body,
        createdAt: now,
      });
    }
    const messageRow: TeamMessageRow = {
      id: messageId,
      client_message_id: opts.clientMessageId,
      team_id: teamId,
      from_member_id: from.id,
      kind,
      to_member_id: kind === "dm" ? (to as TeamMemberRow).id : null,
      body,
      auto_reply: opts.autoReply ? 1 : 0,
      sender_kind: senderKind,
      in_reply_to_message_id: opts.inReplyTo,
      identity_source: identitySource,
      identity_credential_id: identityCredentialId,
      identity_fingerprint: identityFingerprint,
      identity_digest: identityDigest,
      created_at: now,
    };
    const deliveryRows: TeamDeliveryRow[] = [];
    this.store.transaction(() => {
      this.store.insertTeamMessage(messageRow);
      for (const recipient of recipients) {
        const seq = this.store.nextTeamDeliverySeq(recipient.id);
        const deliveryId = this.newId();
        const row: TeamDeliveryRow = {
          id: deliveryId,
          team_id: teamId,
          message_id: messageId,
          recipient_member_id: recipient.id,
          seq,
          status: opts.alreadyDeliveredTurnId ? "delivered" : "pending",
          delivered_at: opts.alreadyDeliveredTurnId ? now : null,
          delivered_turn_id: opts.alreadyDeliveredTurnId ?? null,
          claimed_at: null,
          acknowledged_at: opts.alreadyDeliveredTurnId ? now : null,
          validation_error: null,
          file_rel: deliveryFileName(seq, deliveryId),
          created_at: now,
        };
        this.store.insertTeamDelivery(row);
        deliveryRows.push(row);
      }
    });
    // 投影写文件：失败不回滚消息，repair 能据数据库重建。
    for (const row of deliveryRows) this.writeMailboxProjection(row, messageRow);

    const message = messageView(messageRow);
    const deliveries = deliveryRows.map(deliveryView);
    this.emitEvent(teamId, "message.created", { message, deliveries });
    for (const delivery of deliveries) {
      this.emitEvent(teamId, "delivery.updated", { delivery });
    }
    return { message, deliveries };
  }

  /** 据数据库行写（或重写）信箱文件投影。 */
  writeMailboxProjection(row: TeamDeliveryRow, message?: TeamMessageRow): boolean {
    const msg = message ?? this.store.getTeamMessage(row.message_id);
    if (msg === undefined) return false;
    const payload: MailboxFile = {
      delivery_id: row.id,
      seq: row.seq,
      message_id: msg.id,
      from_member_id: msg.from_member_id,
      kind: msg.kind as "dm" | "broadcast",
      body: msg.body,
      auto_reply: msg.auto_reply === 1,
      created_at: msg.created_at,
    };
    try {
      writeDelivery(this.dataDir, row.team_id, row.recipient_member_id, payload);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 系统消息（任务终态、阻塞、讨论被刹车）。from 行借收件人自己的成员
   * 行占位以满足旧表 NOT NULL，sender_kind='system' 才是真身份，提示词
   * 和界面都按它显示「NexusCore 系统」，不冒充成员。带幂等键。
   */
  sendSystemMessage(
    teamId: string,
    toMemberId: string,
    body: string,
    idempotencyKey: string,
  ): { message: TeamMessage; deliveries: TeamDelivery[]; deduped: boolean } {
    const team = this.requireTeam(teamId);
    const existing = this.store.getTeamMessageByClientId(teamId, idempotencyKey);
    if (existing !== undefined) {
      return {
        message: messageView(existing),
        deliveries: this.store.listTeamDeliveriesByMessage(existing.id).map(deliveryView),
        deduped: true,
      };
    }
    const to = this.requireMember(teamId, toMemberId);
    const result = this.deliverMessage(team, to, "dm", to, body, {
      clientMessageId: idempotencyKey,
      inReplyTo: null,
      autoReply: false,
      senderKind: "system",
    });
    return { ...result, deduped: false };
  }

  /** 发送消息（dm / broadcast），支持 client_message_id 幂等。 */
  sendMessage(
    teamId: string,
    body: SendTeamMessageBody,
    opts: { fromTool?: boolean } = {},
  ): { message: TeamMessage; deliveries: TeamDelivery[]; deduped: boolean } {
    const team = this.requireTeam(teamId);
    if (team.status === "archived" || team.status === "completed") {
      throw invalidTeamState(loc(`团队已 ${team.status}，不能再发送消息`, `The team is ${team.status}; messages can't be sent`), loc("团队归档或完成后不可再发消息", "Archived or done teams can't take messages"));
    }

    const fromMember = this.store.getTeamMember(body.from_member_id);
    if (fromMember === undefined || fromMember.team_id !== teamId) {
      throw messageInvalid(loc("发送者不是该团队成员", "The sender isn't a member of this team"), loc("from_member_id 必须是本团队成员", "from_member_id must be a member of this team"));
    }

    let to: TeamMemberRow | null = null;
    if (body.kind === "dm") {
      const toId = body.to_member_id;
      if (typeof toId !== "string" || toId.length === 0) {
        throw messageInvalid(loc("dm 必须指定收件人", "A DM needs a recipient"), loc("to_member_id 不能为空", "to_member_id can't be empty"));
      }
      const candidate = this.store.getTeamMember(toId);
      if (candidate === undefined || candidate.team_id !== teamId) {
        throw messageInvalid(loc("收件人不是该团队成员", "The recipient isn't a member of this team"), loc("to_member_id 必须是本团队成员", "to_member_id must be a member of this team"));
      }
      if (candidate.id === fromMember.id) {
        throw messageInvalid(loc("不能给自己发私信", "You can't DM yourself"), loc("to_member_id 必须不同于 from_member_id", "to_member_id must differ from from_member_id"));
      }
      to = candidate;
    } else if (body.to_member_id !== undefined && body.to_member_id !== null) {
      throw messageInvalid(loc("广播不能指定收件人", "A broadcast can't name a recipient"), loc("广播的 to_member_id 必须为空", "A broadcast's to_member_id must be empty"));
    }

    // 幂等优先于限额：已存在的 client_message_id 直接返回，不新增任何行/文件。
    const clientMessageId = body.client_message_id ?? null;
    if (clientMessageId !== null && clientMessageId.length > 0) {
      const existing = this.store.getTeamMessageByClientId(teamId, clientMessageId);
      if (existing !== undefined) {
        return {
          message: messageView(existing),
          deliveries: this.store.listTeamDeliveriesByMessage(existing.id).map(deliveryView),
          deduped: true,
        };
      }
    }

    if (fromMember.removed_at || (to !== null && to.removed_at)) {
      throw messageInvalid(loc("成员已被移除，不能再收发团队消息", "This member was removed and can't send or receive team messages"), loc("看当前成员名单", "Check the current member list"));
    }
    if (this.store.countTeamMessages(teamId) >= team.max_messages) {
      throw new HttpError(
        ERROR_CODES.TEAM_LIMIT_EXCEEDED,
        loc(`团队消息数已达上限（${team.max_messages}）`, `The team has reached its message cap (${team.max_messages})`),
        loc("在团队设置里调大消息上限（PATCH /teams/:id 的 max_messages），或归档团队", "Raise the message cap in the team settings (max_messages on PATCH /teams/:id), or archive the team"),
      );
    }
    // B5 防环的另外两道（轮次预算在 worker）：广播冷却 + 原样重复检测。
    // 只管模型工具发出的；用户在界面里连发两遍是他自己的事。
    if (opts.fromTool === true) {
      const recent = this.store.listTeamMessages(teamId).slice(-30);
      const cooldown = team.broadcast_cooldown_seconds ?? 0;
      if (body.kind === "broadcast" && cooldown > 0) {
        const last = [...recent].reverse().find((m) => m.kind === "broadcast" && m.from_member_id === fromMember.id);
        if (last !== undefined && Date.parse(this.now()) - Date.parse(last.created_at) < cooldown * 1000) {
          throw new HttpError(
            ERROR_CODES.TEAM_LIMIT_EXCEEDED,
            loc(`广播冷却中（${cooldown} 秒内只能广播一次）`, `Broadcast is cooling down (one broadcast per ${cooldown} seconds)`),
            loc("重要的话先私信相关成员，别拿广播刷屏", "Send the important part to the relevant members directly instead of flooding everyone"),
          );
        }
      }
      const dup = recent.some(
        (m) =>
          m.from_member_id === fromMember.id &&
          m.kind === body.kind &&
          (m.to_member_id ?? null) === (body.to_member_id ?? null) &&
          m.body.trim() === body.body.trim(),
      );
      if (dup) {
        throw messageInvalid(
          loc("这条和你刚发过的一模一样，没再发", "This is identical to what you just sent, so it wasn't sent again"),
          loc("对方已经收到了；等回复，或者换个说法补新信息", "They already got it; wait for a reply, or add something new"),
        );
      }
    }

    const result = this.deliverMessage(team, fromMember, body.kind, to, body.body, {
      clientMessageId,
      inReplyTo: body.in_reply_to_message_id ?? null,
      autoReply: false,
    });
    return { ...result, deduped: false };
  }

  /**
   * 历史入口：B5 起 worker 不再代发自动回复（消息是成员自己用工具写的）。
   * 方法留给旧调用点/测试，带幂等键时重复调用不产生第二条。
   */
  sendAutoReply(
    teamId: string,
    input: {
      from_member_id: string;
      to_member_id: string;
      body: string;
      in_reply_to_message_id?: string | null;
      client_message_id?: string | null;
    },
  ): { message: TeamMessage; deliveries: TeamDelivery[] } {
    const team = this.requireTeam(teamId);
    if (team.status === "archived" || team.status === "completed") {
      throw invalidTeamState(loc(`团队已 ${team.status}，不能再发送消息`, `The team is ${team.status}; messages can't be sent`), loc("团队归档或完成后不可再发消息", "Archived or done teams can't take messages"));
    }

    const fromMember = this.store.getTeamMember(input.from_member_id);
    if (fromMember === undefined || fromMember.team_id !== teamId) {
      throw messageInvalid(loc("发送者不是该团队成员", "The sender isn't a member of this team"), loc("from_member_id 必须是本团队成员", "from_member_id must be a member of this team"));
    }
    const to = this.store.getTeamMember(input.to_member_id);
    if (to === undefined || to.team_id !== teamId) {
      throw messageInvalid(loc("收件人不是该团队成员", "The recipient isn't a member of this team"), loc("to_member_id 必须是本团队成员", "to_member_id must be a member of this team"));
    }
    if (to.id === fromMember.id) {
      throw messageInvalid(loc("不能给自己发私信", "You can't DM yourself"), loc("to_member_id 必须不同于 from_member_id", "to_member_id must differ from from_member_id"));
    }
    if (input.body.trim() === "") {
      throw messageInvalid(loc("消息内容不能为空", "Message content can't be empty"), loc("body 不能为空白字符串", "body can't be a blank string"));
    }

    if (this.store.countTeamMessages(teamId) >= team.max_messages) {
      throw new HttpError(
        ERROR_CODES.TEAM_LIMIT_EXCEEDED,
        loc(`团队消息数已达上限（${team.max_messages}）`, `The team has reached its message cap (${team.max_messages})`),
        loc("归档团队或提高 max_messages", "Archive the team or raise max_messages"),
      );
    }

    if (input.client_message_id) {
      const existing = this.store.getTeamMessageByClientId(teamId, input.client_message_id);
      if (existing !== undefined) {
        return {
          message: messageView(existing),
          deliveries: this.store.listTeamDeliveriesByMessage(existing.id).map(deliveryView),
        };
      }
    }
    return this.deliverMessage(team, fromMember, "dm", to, input.body, {
      clientMessageId: input.client_message_id ?? null,
      inReplyTo: input.in_reply_to_message_id ?? null,
      autoReply: true,
    });
  }

  /**
   * 收件箱。cursor 是真消费位点：从 1 开始连续已确认的最大 seq
   * （以前是最大 seq，消息还没投出去游标就先跑到头了）。隔离行不挡
   * 游标——它被修复回 pending 后会重新投，确认了游标自然补上。
   */
  getInbox(
    teamId: string,
    memberId: string,
    opts?: { status?: TeamDeliveryStatus },
  ): { deliveries: TeamDelivery[]; cursor: number } {
    this.requireTeam(teamId);
    this.requireMember(teamId, memberId);
    const rows = this.store.listTeamDeliveries(teamId, {
      recipientMemberId: memberId,
      ...(opts?.status ? { status: opts.status } : {}),
    });
    const all = this.store
      .listTeamDeliveries(teamId, { recipientMemberId: memberId })
      .sort((a, b) => a.seq - b.seq);
    let cursor = 0;
    for (const row of all) {
      if (row.seq !== cursor + 1) break;
      if (row.acknowledged_at || row.status === "quarantined") cursor = row.seq;
      else break;
    }
    return { deliveries: rows.map(deliveryView), cursor };
  }

  /**
   * B4 repair：据数据库重建丢失/损坏/被篡改的信箱文件，隔离区合法文件
   * 移回，quarantined 行恢复 pending。文件只是投影，修它不需要猜。
   */
  repairInbox(teamId: string, memberId: string): { repaired: number; remaining: number } {
    this.requireTeam(teamId);
    this.requireMember(teamId, memberId);
    const moved = repairMailbox(this.dataDir, teamId, memberId);
    const remaining = moved.remaining;
    let repaired = moved.repaired.length;
    for (const row of this.store.listTeamDeliveries(teamId, { recipientMemberId: memberId })) {
      const msg = this.store.getTeamMessage(row.message_id);
      if (msg === undefined) continue;
      const onDisk = readDelivery(this.dataDir, teamId, memberId, row.file_rel);
      const intact =
        onDisk.ok &&
        onDisk.payload.body === msg.body &&
        onDisk.payload.from_member_id === msg.from_member_id &&
        onDisk.payload.message_id === msg.id;
      if (!intact) {
        if (this.writeMailboxProjection(row, msg)) repaired += 1;
      }
      if (row.status === "quarantined" || row.status === "failed") {
        // failed 也放回来：唤醒重试用尽/要人动手的投递，修好原因后
        // 这就是人工出口。重试账清零，不然放回来立刻又到上限。
        this.store.transitionTeamDelivery(row.id, [row.status], {
          status: "pending",
          validation_error: null,
          wake_attempts: 0,
          next_attempt_at: null,
          last_error_json: null,
        });
        if (row.status === "failed") repaired += 1;
        const latest = this.store.getTeamDelivery(row.id) ?? row;
        this.emitEvent(teamId, "delivery.updated", { delivery: deliveryView(latest) });
      }
    }
    this.emitEvent(teamId, "mailbox.repaired", {
      member_id: memberId,
      repaired,
      remaining: remaining.length,
    });
    return { repaired, remaining: remaining.length };
  }

  /** 取消活动尝试并置为指定终态。 */
  private async cancelActiveAttempts(
    teamId: string,
    attempts: TeamAttemptRow[],
    now: string,
    status: "interrupted" | "cancelled",
  ): Promise<void> {
    for (const attempt of attempts) {
      try {
        await this.runtime.cancel(attempt.session_id);
      } catch {
        // 会话可能已不在运行，忽略。
      }
      this.store.updateTeamAttempt(attempt.id, { status, ended_at: now });
      // 没真启动轮次的预留当场释放；启动过的由 runtime 按用量结算。
      if (attempt.turn_id === null && attempt.reservation_id) {
        this.budgetRef()?.releaseReservation(attempt.reservation_id);
      }
      this.emitEvent(teamId, "attempt.status", {
        attempt_id: attempt.id,
        task_id: attempt.task_id,
        member_id: attempt.member_id,
        status,
      });
    }
  }

  /**
   * 用户暂停打断的 running 任务回 ready，永远不因为暂停 failed（B4-3）。
   * attempt_count 按「真正吃掉的尝试」重算，中断不算成员的失败。
   */
  private requeueRunningTask(teamId: string, task: TeamTaskRow, _now: string): void {
    const consumed = consumedAttempts(this.store.listTeamAttempts(task.id));
    this.transitionTask(teamId, task.id, "ready", {
      ended_at: null,
      attempt_count: consumed,
      status_reason: "被暂停打断，恢复后继续（这次不算失败）",
    }, { from: ["running"] });
  }

  private setMemberStatus(teamId: string, member: TeamMemberRow, next: TeamMemberStatus, now: string): void {
    const from = member.status as TeamMemberStatus;
    this.store.updateTeamMember(member.id, { status: next, updated_at: now });
    const latest = this.store.getTeamMember(member.id) ?? member;
    this.emitEvent(teamId, "member.status", { member: memberView(latest), from, to: next });
  }

  /** 暂停团队：中断活动尝试、任务回退、成员挂起。 */
  async pauseTeam(teamId: string): Promise<Team> {
    const team = this.requireTeam(teamId);
    if (team.status !== "active") {
      throw invalidTeamState(loc(`团队当前为 ${team.status}，不能暂停`, `The team is ${team.status} and can't pause`), loc("只有活动中的团队可以暂停", "Only an active team can pause"));
    }
    const now = this.now();

    const active = this.store.listTeamAttemptsByStatus(teamId, ["queued", "starting", "running"]);
    await this.cancelActiveAttempts(teamId, active, now, "interrupted");
    // 覆盖无 attempt 的消息驱动轮次：running 成员一律取消其会话轮次。
    for (const member of this.store.listTeamMembers(teamId)) {
      if (member.status !== "running") continue;
      try {
        await this.runtime.cancel(member.session_id);
      } catch {
        // 会话可能已不在运行，忽略。
      }
    }
    for (const attempt of active) {
      const task = this.store.getTeamTask(attempt.task_id);
      if (task !== undefined && task.status === "running") {
        this.requeueRunningTask(teamId, task, now);
      }
    }

    for (const member of this.store.listTeamMembers(teamId)) {
      if (member.status === "idle" || member.status === "running") {
        this.setMemberStatus(teamId, member, "suspended", now);
      }
    }

    this.store.updateTeam(teamId, { status: "paused", updated_at: now });
    const view = teamView(this.requireTeam(teamId));
    this.emitEvent(teamId, "team.paused", { team: view });
    return view;
  }

  /** 恢复团队：suspended 成员回 idle。 */
  resumeTeam(teamId: string): Team {
    const team = this.requireTeam(teamId);
    if (team.status !== "paused") {
      throw invalidTeamState(loc(`团队当前为 ${team.status}，不能恢复`, `The team is ${team.status} and can't resume`), loc("只有暂停中的团队可以恢复", "Only a paused team can resume"));
    }
    const now = this.now();
    for (const member of this.store.listTeamMembers(teamId)) {
      if (member.status === "suspended") {
        this.setMemberStatus(teamId, member, "idle", now);
      }
    }
    this.store.updateTeam(teamId, { status: "active", updated_at: now });
    const view = teamView(this.requireTeam(teamId));
    this.emitEvent(teamId, "team.resumed", { team: view });
    return view;
  }

  /** 归档团队：取消尝试与 running 任务，成员全部 stopped。 */
  async archiveTeam(teamId: string): Promise<Team> {
    const team = this.requireTeam(teamId);
    if (team.status === "archived" || team.status === "completed") {
      throw invalidTeamState(loc(`团队已 ${team.status}，不能再归档`, `The team is ${team.status} and can't be archived again`), loc("归档或完成的团队不可再归档", "Archived or done teams can't be archived again"));
    }
    const now = this.now();

    const active = this.store.listTeamAttemptsByStatus(teamId, ["queued", "starting", "running"]);
    await this.cancelActiveAttempts(teamId, active, now, "cancelled");
    // 覆盖无 attempt 的消息驱动轮次。
    for (const member of this.store.listTeamMembers(teamId)) {
      if (member.status !== "running") continue;
      try {
        await this.runtime.cancel(member.session_id);
      } catch {
        // 会话可能已不在运行，忽略。
      }
    }

    for (const task of this.store.listTeamTasks(teamId)) {
      if (task.status === "running" || task.status === "waiting") {
        this.transitionTask(teamId, task.id, "cancelled", {
          ended_at: now,
          status_reason: "团队归档",
        }, { from: [task.status as TeamTaskStatus] });
      }
    }

    for (const member of this.store.listTeamMembers(teamId)) {
      if (member.status !== "stopped") {
        this.setMemberStatus(teamId, member, "stopped", now);
      }
    }

    this.revokeAllIdentities(teamId, now);
    this.store.updateTeam(teamId, { status: "archived", updated_at: now });
    const view = teamView(this.requireTeam(teamId));
    this.emitEvent(teamId, "team.archived", { team: view });
    return view;
  }

  /** 暂停成员：running 时先中断其活动尝试。 */
  async pauseMember(teamId: string, memberId: string): Promise<TeamMember> {
    this.requireMutableTeam(teamId);
    const member = this.requireMember(teamId, memberId);
    if (member.status === "suspended" || member.status === "stopped") {
      throw invalidTeamState(loc(`成员当前为 ${member.status}，不能暂停`, `The member is ${member.status} and can't pause`), loc("已暂停或已停止的成员不可再暂停", "Paused or stopped members can't pause again"));
    }
    const now = this.now();

    if (member.status === "running") {
      const active = this.store
        .listTeamAttemptsByStatus(teamId, ["queued", "starting", "running"])
        .filter((a) => a.member_id === memberId);
      await this.cancelActiveAttempts(teamId, active, now, "interrupted");
      // 覆盖无 attempt 的消息驱动轮次。
      try {
        await this.runtime.cancel(member.session_id);
      } catch {
        // 会话可能已不在运行，忽略。
      }
      for (const attempt of active) {
        const task = this.store.getTeamTask(attempt.task_id);
        if (task !== undefined && task.status === "running") {
          this.requeueRunningTask(teamId, task, now);
        }
      }
    }

    this.setMemberStatus(teamId, member, "suspended", now);
    return memberView(this.store.getTeamMember(memberId) ?? member);
  }

  /** 恢复成员：suspended → idle（团队暂停时不可恢复）。 */
  resumeMember(teamId: string, memberId: string): TeamMember {
    const team = this.requireTeam(teamId);
    const member = this.requireMember(teamId, memberId);
    if (team.status === "paused") {
      throw invalidTeamState(loc("团队处于暂停状态，先恢复团队", "The team is paused; resume the team first"), loc("先调用 resumeTeam 再恢复成员", "Call resumeTeam before resuming the member"));
    }
    if (member.status !== "suspended") {
      throw invalidTeamState(loc(`成员当前为 ${member.status}，不能恢复`, `The member is ${member.status} and can't resume`), loc("只有暂停中的成员可以恢复", "Only a paused member can resume"));
    }
    this.setMemberStatus(teamId, member, "idle", this.now());
    return memberView(this.store.getTeamMember(memberId) ?? member);
  }

  /** 重置成员：failed / unavailable / stopped → idle（团队暂停时为 suspended）。 */
  resetMember(teamId: string, memberId: string): TeamMember {
    const team = this.requireTeam(teamId);
    const member = this.requireMember(teamId, memberId);
    if (member.status !== "failed" && member.status !== "unavailable" && member.status !== "stopped") {
      throw invalidTeamState(
        loc(`成员当前为 ${member.status}，不能重置`, `The member is ${member.status} and can't reset`),
        loc("只有 failed / unavailable / stopped 的成员可以重置", "Only failed / unavailable / stopped members can reset"),
      );
    }
    const now = this.now();
    const from = member.status as TeamMemberStatus;
    const next: TeamMemberStatus = team.status === "paused" ? "suspended" : "idle";
    this.store.updateTeamMember(memberId, { status: next, last_error_json: null, updated_at: now });
    const latest = this.store.getTeamMember(memberId) ?? member;
    const view = memberView(latest);
    this.emitEvent(teamId, "member.status", { member: view, from, to: next });
    return view;
  }

  // ───────────────────────── B4/B5：设置、裁决、完成、成员出口、审批 ─────────────────────────

  /** 团队设置真端点：消息上限、防环参数、人工放行讨论。 */
  patchTeam(teamId: string, patch: PatchTeamBody): Team {
    const team = this.requireTeam(teamId);
    const now = this.now();
    this.store.updateTeam(teamId, {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.max_messages !== undefined ? { max_messages: patch.max_messages } : {}),
      ...(patch.max_members !== undefined ? { max_members: patch.max_members } : {}),
      ...(patch.discussion_turn_budget !== undefined
        ? { discussion_turn_budget: patch.discussion_turn_budget }
        : {}),
      ...(patch.broadcast_cooldown_seconds !== undefined
        ? { broadcast_cooldown_seconds: patch.broadcast_cooldown_seconds }
        : {}),
      ...(patch.release_discussion === true ? { discussion_turns_used: 0 } : {}),
      ...(patch.workspace_path !== undefined ? { workspace_path: assertWorkspaceDir(patch.workspace_path) } : {}),
      updated_at: now,
    });
    const view = teamView(this.requireTeam(teamId));
    this.emitEvent(teamId, "team.updated", { team: view });
    if (patch.release_discussion === true) {
      this.emitEvent(teamId, "discussion.released", {
        previous_turns_used: team.discussion_turns_used ?? 0,
      });
    }
    return view;
  }

  /**
   * review/failed 人工裁决：重试/改派给新 attempt（历史保留，attempt
   * 上限跟着抬，重新派单不再是点了没反应的死按钮 B4-5），放弃取消，
   * review 还能直接接受。
   */
  adjudicateTask(teamId: string, taskId: string, body: AdjudicateTeamTaskBody): TeamTask {
    this.requireMutableTeam(teamId);
    const task = this.requireTask(teamId, taskId);
    if (task.status !== "review" && task.status !== "failed") {
      throw invalidTeamState(loc(`任务当前为 ${task.status}，不需要裁决`, `The task is ${task.status} and doesn't need adjudication`), loc("只有 review/failed 能裁决", "Only review/failed can be adjudicated"));
    }
    const now = this.now();
    let moved: TeamTaskRow | null = null;
    if (body.action === "abandon") {
      moved = this.transitionTask(teamId, taskId, "cancelled", {
        ended_at: now,
        status_reason: body.note ?? "裁决放弃",
      });
    } else if (body.action === "accept") {
      if (task.status !== "review") {
        throw invalidTeamState(loc("failed 任务不能直接接受", "A failed task can't be accepted directly"), loc("重试、改派或放弃", "Retry, reassign or abandon"));
      }
      // B6/B7：隔离区里还有没合并的变更时，「接受」不能绕过合并——
      // 那样任务 succeeded 了、下游解锁了，文件却不在主工作区。
      const unmerged = this.store.listTaskIsolations(taskId)
        .filter((r) => ["active", "prepared", "conflict"].includes(r.status))
        .filter((r) => r.mode === "worktree" || r.mode === "copy");
      if (unmerged.length > 0) {
        throw invalidTeamState(
          loc("这个任务的隔离区还有没合并的变更，不能直接接受", "This task's isolation still has unmerged changes, so it can't be accepted directly"),
          loc("批准合并（冲突先收拾主工作区），或裁决重试让成员修，或放弃", "Approve the merge (tidy the main workspace first if there are conflicts), send it back for the member to fix, or abandon it"),
        );
      }
      moved = this.transitionTask(teamId, taskId, "succeeded", {
        ended_at: now,
        status_reason: body.note ?? "裁决接受现有结果",
      });
    } else {
      const assignee =
        body.action === "reassign"
          ? (body.member_id ?? null)
          : (body.member_id ?? task.assignee_member_id);
      if (assignee !== null) {
        const member = this.requireMemberOfTeam(teamId, assignee);
        if (member.removed_at) throw invalidTeamState(loc("这个成员已被移除", "This member was removed"), loc("选还在队的成员", "Pick a member still on the team"));
      }
      const consumed = consumedAttempts(this.store.listTeamAttempts(taskId));
      const others = this.store.listTeamTasks(teamId).filter((t) => t.id !== taskId);
      const derived = deriveInitialStatus(
        taskView(task).depends_on,
        Object.fromEntries(others.map((t) => [t.id, t.status as TeamTaskStatus])),
      );
      moved = this.transitionTask(teamId, taskId, derived === "blocked" ? "blocked" : "ready", {
        assignee_member_id: assignee,
        auto_dispatch: assignee === null ? 1 : 0,
        attempt_count: consumed,
        max_attempts: Math.max(task.max_attempts, consumed + (body.extra_attempts ?? 1)),
        ended_at: null,
        gate_pending: 0,
        status_reason: body.note ?? (body.action === "reassign" ? "裁决改派" : "裁决重试"),
      });
    }
    if (moved === null) throw invalidTeamState(loc("任务状态刚被别人改了", "Someone else just changed this task's state"), loc("刷新后重试", "Refresh and retry"));
    const view = taskView(moved);
    this.emitEvent(teamId, "task.adjudicated", { task: view, action: body.action, note: body.note ?? null });
    return view;
  }

  /**
   * B7 结构化提交：只记结论并挂「等验收」，成员不能自己宣布完成。
   * 以前 waiting/ready 时提交直接 succeeded 并解锁下游，程序连文件
   * 都没看一眼。现在 worker 的验收门在这一轮结束后真跑检查、核对
   * 范围、处理合并，过了才完成；没过带真输出返工，越界/空结果进
   * review。running 和 waiting 走同一道门，不再有后门。
   */
  submitResult(
    teamId: string,
    taskId: string,
    input: {
      summary: string;
      details?: string;
      artifacts?: TeamArtifact[];
      evidence?: string[];
      open_questions?: string[];
      next_steps?: string[];
      constraints?: string[];
      submittedByMemberId: string;
    },
  ): { task: TeamTask; completed: boolean; gate_pending: boolean; note: string } {
    this.requireMutableTeam(teamId);
    const task = this.requireTask(teamId, taskId);
    if (!["running", "waiting", "ready", "review"].includes(task.status)) {
      throw invalidTeamState(loc(`任务当前为 ${task.status}，不能提交结果`, `The task is ${task.status}; results can't be submitted`), loc("看任务状态", "Check the task state"));
    }
    const result = {
      summary: input.summary,
      details: input.details ?? null,
      artifacts: normalizeArtifacts(input.artifacts),
      evidence: input.evidence ?? [],
      open_questions: input.open_questions ?? [],
      next_steps: input.next_steps ?? [],
      constraints: input.constraints ?? [],
      submitted_by_member_id: input.submittedByMemberId,
      submitted_at: this.now(),
    };
    this.store.updateTeamTask(taskId, {
      result_json: JSON.stringify(result),
      result_summary: input.summary.slice(0, 2000),
      // 产物以程序回填为准（验收时合并），成员声明的先留在 result 里。
      gate_pending: 1,
      updated_at: this.now(),
    });
    const view = taskView(this.store.getTeamTask(taskId) ?? task);
    this.emitEvent(teamId, "task.submitted", { task: view });
    const checks = view.acceptance_checks ?? [];
    return {
      task: view,
      completed: false,
      gate_pending: true,
      note: checks.length > 0
        ? `收到了，但还不算完成：这一轮结束后程序会在隔离区真跑 ${checks.length} 条验收检查并核对变更范围。过了才合并/解锁下游，没过会带着真输出打回来返工。`
        : "收到了，但还不算完成：这一轮结束后程序会核对变更范围和结论（这个任务没定义命令检查，所以是轻门）。过了才解锁下游。",
    };
  }

  /** 任务终态通知 lead（B5 通知通道；使命团队等 B12 周期回流）。 */
  notifyTaskDone(teamId: string, task: TeamTaskRow): void {
    if (this.missionIdOfTeam(teamId) !== null) return;
    const team = this.store.getTeam(teamId);
    if (team === undefined || team.lead_member_id === null) return;
    if (task.assignee_member_id === team.lead_member_id && task.status === "succeeded") {
      // lead 自己干的活不用系统再通知它自己一遍，省一轮。
      return;
    }
    const who = task.assignee_member_id
      ? (this.store.getTeamMember(task.assignee_member_id)?.name ?? task.assignee_member_id)
      : "未指派";
    const open = this.store
      .listTeamTasks(teamId)
      .filter((t) => !["succeeded", "cancelled"].includes(t.status));
    this.notifyLead(
      teamId,
      `任务「${task.title}」（${who}）已${task.status === "succeeded" ? "完成" : task.status}。` +
        (task.result_summary ? `结果：${task.result_summary.slice(0, 1500)}` : "") +
        ((parseJsonOrNull(task.gate_json ?? null) as { reason?: string } | null)?.reason
          ? ` 程序验收：${(parseJsonOrNull(task.gate_json ?? null) as { reason: string }).reason}。`
          : "") +
        (task.status === "review" && task.status_reason ? ` 卡在：${task.status_reason}。` : "") +
        (open.length === 0
          ? " 所有任务都到终态了：汇总给用户，或者用 nexus_team_complete_team 收尾。"
          : ` 还剩 ${open.length} 个没到终态：${open.map((t) => `「${t.title}」${t.status}`).join("、")}。`),
      `system:task-done-${task.id}-${task.status}-${task.attempt_count}-${task.updated_at}`,
    );
  }

  /** 成员等回复：任务进 waiting，轮次结束不被判成功也不被判失败。 */
  markTaskWaiting(teamId: string, taskId: string, reason: string): TeamTask {
    const task = this.requireTask(teamId, taskId);
    const moved = this.transitionTask(teamId, taskId, "waiting", {
      status_reason: reason,
    }, { from: ["running", "ready"] });
    if (moved === null) {
      throw invalidTeamState(loc(`任务当前为 ${task.status}，不能转 waiting`, `The task is ${task.status} and can't go waiting`), loc("只有 running/ready 能等", "Only running/ready can wait"));
    }
    const view = taskView(moved);
    this.emitEvent(teamId, "task.waiting", { task: view, reason });
    return view;
  }

  /** 收尾清单 + 真完成路径。没收干净又不 force，就把清单原样退回去。 */
  completeTeam(teamId: string, body: CompleteTeamBody = {}): { team: Team; closeout: Record<string, unknown> } {
    const team = this.requireTeam(teamId);
    if (team.status === "completed" || team.status === "archived") {
      throw invalidTeamState(loc(`团队已 ${team.status}`, `The team is already ${team.status}`), loc("不用重复收尾", "No need to wrap up twice"));
    }
    const tasks = this.store.listTeamTasks(teamId);
    const open = tasks.filter((t) => !["succeeded", "cancelled", "failed"].includes(t.status));
    const running = this.store.listTeamAttemptsByStatus(teamId, ["queued", "starting", "running"]);
    const pending = this.store.listTeamDeliveries(teamId, { status: "pending" });
    const checklist = {
      tasks_total: tasks.length,
      tasks_succeeded: tasks.filter((t) => t.status === "succeeded").length,
      tasks_failed: tasks.filter((t) => t.status === "failed").length,
      tasks_cancelled: tasks.filter((t) => t.status === "cancelled").length,
      tasks_open: open.map((t) => ({ id: t.id, title: t.title, status: t.status })),
      running_attempts: running.length,
      pending_deliveries: pending.length,
    };
    if (body.force !== true && (open.length > 0 || running.length > 0)) {
      throw new HttpError(
        ERROR_CODES.TEAM_INVALID_STATE,
        loc("还有任务没到终态，不能收尾", "Some tasks haven't reached a final state, so the team can't wrap up"),
        loc("等它们完成/裁决，或者明确 force", "Wait for them to finish or get adjudicated, or explicitly force it"),
        { checklist },
      );
    }
    const closeout = { ...checklist, summary: body.summary ?? null, forced: body.force === true, completed_at: this.now() };
    const now = this.now();
    for (const member of this.store.listTeamMembers(teamId)) {
      if (member.role !== "lead" && member.status !== "stopped") {
        this.setMemberStatus(teamId, member, "stopped", now);
      } else if (member.role === "lead") {
        // lead 是父会话本人：团队完了它还要陪用户聊天，回 idle 不停机。
        this.setMemberStatus(teamId, member, "idle", now);
      }
    }
    this.revokeAllIdentities(teamId, now);
    this.store.updateTeam(teamId, { status: "completed", closeout_json: JSON.stringify(closeout), updated_at: now });
    const view = teamView(this.requireTeam(teamId));
    this.emitEvent(teamId, "team.completed", { team: view, closeout });
    return { team: view, closeout };
  }

  /** 移除成员：停轮次、未完成任务摘下指派、行保留（历史和账都要认人）。 */
  async removeMember(teamId: string, memberId: string): Promise<TeamMember> {
    this.requireMutableTeam(teamId);
    const member = this.requireMember(teamId, memberId);
    if (member.role === "lead") {
      throw invalidTeamState(loc("lead 是父会话本人，不能移除", "The lead is the parent session itself and can't be removed"), loc("想结束团队就收尾或归档", "To end the team, wrap it up or archive it"));
    }
    if (member.removed_at) return memberView(member);
    const now = this.now();
    const active = this.store
      .listTeamAttemptsByStatus(teamId, ["queued", "starting", "running"])
      .filter((a) => a.member_id === memberId);
    await this.cancelActiveAttempts(teamId, active, now, "interrupted");
    try {
      await this.runtime.cancel(member.session_id);
    } catch {
      // 没在跑就不用取消。
    }
    for (const task of this.store.listTeamTasks(teamId)) {
      if (task.assignee_member_id !== memberId) continue;
      if (task.status === "running" || task.status === "waiting") {
        this.transitionTask(teamId, task.id, "ready", {
          assignee_member_id: null,
          attempt_count: consumedAttempts(this.store.listTeamAttempts(task.id)),
          status_reason: `成员「${member.name}」被移除，等重新指派`,
        }, { from: [task.status as TeamTaskStatus] });
      } else if (["ready", "blocked", "pending", "review"].includes(task.status)) {
        this.store.updateTeamTask(task.id, { assignee_member_id: null, updated_at: now });
      }
    }
    this.store.updateTeamMember(memberId, { status: "stopped", removed_at: now, updated_at: now });
    const revoked = this.identity
      ? this.identity.revokeTeamIdentity(teamId, memberId)
      : this.store.revokeIdentityCredentials(TEAM_IDENTITY_PRINCIPAL_KIND, teamIdentityPrincipalId(teamId, memberId), now);
    if (revoked > 0) {
      this.emitEvent(teamId, "team.identity_revoked", { team_id: teamId, member_id: memberId, revoked_count: revoked });
    }
    const view = memberView(this.store.getTeamMember(memberId) ?? member);
    this.emitEvent(teamId, "member.removed", { member: view });
    return view;
  }

  /** 8.6：吊销团队下全部自签发身份令牌。 */
  private revokeAllIdentities(teamId: string, ts: string): void {
    let revoked = 0;
    for (const member of this.store.listTeamMembers(teamId)) {
      revoked += this.identity
        ? this.identity.revokeTeamIdentity(teamId, member.id)
        : this.store.revokeIdentityCredentials(TEAM_IDENTITY_PRINCIPAL_KIND, teamIdentityPrincipalId(teamId, member.id), ts);
    }
    if (revoked > 0) {
      this.emitEvent(teamId, "team.identity_revoked", { team_id: teamId, member_id: null, revoked_count: revoked });
    }
  }

  /** 8.6：查看团队身份元数据（只返回指纹和作用域，永不回明文令牌）。 */
  listTeamIdentities(teamId: string): TeamIdentity[] {
    this.requireTeam(teamId);
    if (this.identity) return this.identity.listTeamIdentities(teamId);
    const out: TeamIdentity[] = [];
    for (const member of this.store.listTeamMembers(teamId)) {
      const role = (member.role === "lead" ? "lead" : "member") as TeamMemberRole;
      for (const row of this.store.listIdentityCredentials(TEAM_IDENTITY_PRINCIPAL_KIND, teamIdentityPrincipalId(teamId, member.id))) {
        out.push({
          id: row.id,
          team_id: teamId,
          member_id: member.id,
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
        });
      }
    }
    return out;
  }

  /** 8.6：轮换 lead 或指定成员的自签发团队身份令牌，旧令牌立即失效，明文仅在本次响应返回一次。 */
  rotateTeamIdentity(teamId: string, memberId?: string): { identity: TeamIdentity; token: string } {
    const team = this.requireMutableTeam(teamId);
    const targetId = memberId ?? team.lead_member_id;
    if (!targetId) {
      throw invalidTeamState(loc("团队没有 lead 成员", "The team has no lead member"), loc("传 member_id 指定成员", "Pass member_id to select a member"));
    }
    const member = this.requireMember(teamId, targetId);
    if (member.removed_at) {
      throw invalidTeamState(loc("已移除成员不能轮换身份令牌", "A removed member can't rotate its identity token"), loc("选择在队成员", "Choose an active member"));
    }
    const role = (member.role === "lead" ? "lead" : "member") as TeamMemberRole;
    const issued = this.identity
      ? this.identity.issueTeamIdentity(teamId, member.id, role)
      : issueTeamIdentityRecord(this.store, teamId, member.id, role, this.now());
    this.emitEvent(teamId, "team.identity_rotated", { identity: issued.identity });
    return issued;
  }

  /** 8.6：核验一条团队消息的身份来源、凭据归属和完整性摘要。 */
  verifyMessageIdentity(teamId: string, messageId: string): VerifyTeamMessageIdentityResponse {
    this.requireTeam(teamId);
    const row = this.store.getTeamMessage(messageId);
    if (row === undefined || row.team_id !== teamId) {
      throw new HttpError(
        ERROR_CODES.TEAM_MESSAGE_INVALID,
        loc("团队消息不存在", "Team message doesn't exist"),
        loc("核对 team_id 与 message_id", "Check team_id and message_id"),
      );
    }
    const source = (row.identity_source ?? null) as VerifyTeamMessageIdentityResponse["identity_source"];
    const credId = row.identity_credential_id ?? null;
    const fingerprint = row.identity_fingerprint ?? null;
    const digest = row.identity_digest ?? null;
    if (!source || !digest) {
      return {
        message_id: row.id,
        team_id: row.team_id,
        from_member_id: row.from_member_id,
        verified: false,
        identity_source: source,
        identity_credential_id: credId,
        identity_fingerprint: fingerprint,
        identity_digest: digest,
        reason: localized(loc("旧版本消息没有身份审计字段", "Legacy message predates identity audit fields")),
      };
    }
    if (source === "owner" || source === "system") {
      const expected = computeTeamMessageDigest({
        credentialId: source,
        teamId: row.team_id,
        fromMemberId: row.from_member_id,
        kind: row.kind,
        toMemberId: row.to_member_id,
        body: row.body,
        createdAt: row.created_at,
      });
      const ok = expected === digest;
      return {
        message_id: row.id,
        team_id: row.team_id,
        from_member_id: row.from_member_id,
        verified: ok,
        identity_source: source,
        identity_credential_id: credId,
        identity_fingerprint: fingerprint,
        identity_digest: digest,
        reason: ok
          ? localized(loc(`来源 ${source} 摘要核验通过`, `Digest verified for source ${source}`))
          : localized(loc("消息摘要不匹配，正文或元数据可能被改动", "Message digest mismatch; body or metadata may have been modified")),
      };
    }
    if (!credId) {
      return {
        message_id: row.id,
        team_id: row.team_id,
        from_member_id: row.from_member_id,
        verified: false,
        identity_source: source,
        identity_credential_id: null,
        identity_fingerprint: fingerprint,
        identity_digest: digest,
        reason: localized(loc("缺少团队身份凭据 ID", "Missing team identity credential ID")),
      };
    }
    const cred = this.store.findIdentityCredentialById(credId);
    const expectedPrincipal = teamIdentityPrincipalId(row.team_id, row.from_member_id);
    if (!cred || cred.principal_kind !== TEAM_IDENTITY_PRINCIPAL_KIND || cred.principal_id !== expectedPrincipal) {
      return {
        message_id: row.id,
        team_id: row.team_id,
        from_member_id: row.from_member_id,
        verified: false,
        identity_source: source,
        identity_credential_id: credId,
        identity_fingerprint: fingerprint,
        identity_digest: digest,
        reason: localized(loc("身份凭据不存在或不属于该发件成员", "Identity credential missing or doesn't belong to this sender")),
      };
    }
    const expectedFp = cred.token_hash.slice(0, 16);
    const expectedDigest = computeTeamMessageDigest({
      credentialId: credId,
      teamId: row.team_id,
      fromMemberId: row.from_member_id,
      kind: row.kind,
      toMemberId: row.to_member_id,
      body: row.body,
      createdAt: row.created_at,
    });
    const ok = fingerprint === expectedFp && digest === expectedDigest;
    return {
      message_id: row.id,
      team_id: row.team_id,
      from_member_id: row.from_member_id,
      verified: ok,
      identity_source: source,
      identity_credential_id: credId,
      identity_fingerprint: fingerprint,
      identity_digest: digest,
      reason: ok
        ? localized(loc("NexusCore 自签发团队身份及消息摘要核验通过", "NexusCore-issued team identity and message digest verified"))
        : localized(loc("指纹或摘要不匹配，消息或凭据记录可能被改动", "Fingerprint or digest mismatch; message or credential record may have been modified")),
    };
  }

  /** 替换成员：新人入队，旧人未完成的活转过去，旧人移除。 */
  async replaceMember(
    teamId: string,
    memberId: string,
    spec: AddTeamMemberBody,
    transferTasks = true,
  ): Promise<{ removed: TeamMember; member: TeamMember; transferred_task_ids: string[] }> {
    const old = this.requireMember(teamId, memberId);
    if (old.role === "lead") throw invalidTeamState(loc("lead 不能替换", "The lead can't be replaced"), loc("lead 是父会话本人", "The lead is the parent session itself"));
    const mine = this.store
      .listTeamTasks(teamId)
      .filter((t) => t.assignee_member_id === memberId && !["succeeded", "cancelled", "failed"].includes(t.status))
      .map((t) => t.id);
    // 先建新人（上限先放行一个，旧人马上走），建失败旧人原样留着。
    const member = await this.addMember(teamId, spec, { bypassLimit: true });
    const removed = await this.removeMember(teamId, memberId);
    const transferred: string[] = [];
    if (transferTasks) {
      for (const id of mine) {
        const task = this.store.getTeamTask(id);
        if (task === undefined || ["succeeded", "cancelled", "failed"].includes(task.status)) continue;
        this.store.updateTeamTask(id, {
          assignee_member_id: member.id,
          status_reason: `由「${old.name}」转给「${member.name}」`,
          updated_at: this.now(),
        });
        transferred.push(id);
        // B6：换人走同一个交接信封。新人（可能换了执行器）开工时
        // 提示词里带它，不用靠摘要猜上一手干到哪。
        const envelope = buildAndStoreHandoff({
          store: this.store, teamId, task: this.store.getTeamTask(id) ?? task,
          reason: "member_replaced", fromMemberId: memberId, toMemberId: member.id, now: this.now,
        });
        this.emitEvent(teamId, "handoff.created", { task_id: id, handoff_id: envelope.id, reason: envelope.reason });
        const latest = this.store.getTeamTask(id) ?? task;
        this.emitEvent(teamId, "task.updated", { task: taskView(latest) });
      }
    }
    return { removed, member, transferred_task_ids: transferred };
  }

  /* ---------------------------------------------------------- 审批 */

  /** 超授权的动作进审批，智能体不能自批（批准只能从主人面 API 进）。 */
  requestApproval(
    teamId: string,
    kind: string,
    requestedByMemberId: string | null,
    payload: Record<string, unknown>,
    reason: string,
  ): { id: string; status: string; kind: string; reason: string } {
    const id = this.newId();
    const now = this.now();
    const team = this.store.getTeam(teamId);
    this.store.transaction(() => {
      this.store.db
        .prepare(
          `INSERT INTO team_approvals (id, team_id, kind, requested_by_member_id, payload_json, reason, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(id, teamId, kind, requestedByMemberId, JSON.stringify(payload), reason, now);
      // 第三阶段接缝：同一条进 A7 统一收件箱（同 id）。team_approvals 是
      // 执行记录（批准真建人），approval_items 是用户唯一要看的队列——
      // 两张表在一个事务里生，决定/拒绝/过期三处都同步，不许一边批了
      // 一边还挂着。风险给 high：加人是花钱的事，不进批量批准。
      // 有效期 30 天：没人阻塞着等它，但沉默最终仍是拒绝，不是永久挂着。
      this.store.db
        .prepare(
          `INSERT INTO approval_items (id, kind, status, session_id, turn_id, harness, instance_id,
             mission_id, action_kind, tool_name, summary, detail_json, action_hash, scope_key, risk,
             supports_modify, version, created_at, expires_at, decided_at, decision, decided_by,
             decision_reason, consumed_at)
           VALUES (?, 'team_approval', 'pending', ?, NULL, NULL, NULL, NULL, 'tool', ?, ?, ?, ?, NULL,
             ?, 0, 1, ?, ?, NULL, NULL, NULL, NULL, NULL)`,
        )
        .run(
          id,
          team?.parent_session_id ?? null,
          `nexus_team.${kind}`,
          reason,
          JSON.stringify(approvalDetail({ team_id: teamId, team_kind: kind, requested_by_member_id: requestedByMemberId, ...payload })),
          actionHashOf({ action_kind: "tool", tool_name: `nexus_team.${kind}`, params: { team_id: teamId, ...payload } }),
          kind === "mission_memory" ? "low" : kind === "mission_task" ? "medium" : "high",
          now,
          new Date(Date.parse(now) + 30 * 24 * 60 * 60 * 1000).toISOString(),
        );
    });
    this.emitEvent(teamId, "approval.requested", { approval_id: id, kind, reason, payload });
    return { id, status: "pending", kind, reason };
  }

  listApprovals(teamId: string): Array<Record<string, unknown>> {
    this.requireTeam(teamId);
    const rows = this.store.db
      .prepare("SELECT * FROM team_approvals WHERE team_id = ? ORDER BY created_at ASC")
      .all(teamId) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      ...r,
      payload: parseJsonOrNull(r["payload_json"] as string),
      result: parseJsonOrNull((r["result_json"] as string | null) ?? null),
    }));
  }

  /** 主人批准/拒绝。批准 spawn_member 就真把人建出来，不只是改个状态。 */
  async resolveApproval(teamId: string, approvalId: string, approve: boolean): Promise<Record<string, unknown>> {
    this.requireTeam(teamId);
    const row = this.store.db
      .prepare("SELECT * FROM team_approvals WHERE id = ? AND team_id = ?")
      .get(approvalId, teamId) as Record<string, unknown> | undefined;
    if (row === undefined) {
      throw new HttpError(ERROR_CODES.TEAM_NOT_FOUND, loc(`找不到审批请求: ${approvalId}`, `Approval request not found: ${approvalId}`), loc("检查 approval id", "Check the approval id"));
    }
    if (row["status"] !== "pending") {
      throw invalidTeamState(loc(`审批已经 ${String(row["status"])}`, `The approval is already ${String(row["status"])}`), loc("不用重复处理", "No need to handle it twice"));
    }
    let result: Record<string, unknown> | null = null;
    if (approve && row["kind"] === "spawn_member") {
      const payload = parseJsonOrNull(row["payload_json"] as string) as { spec: AddTeamMemberBody; brief?: string | null };
      const member = await this.addMember(teamId, payload.spec, { bypassLimit: true });
      // brief 以前批准后就丢了：新人进来一脸茫然。批准建人后照原样投递。
      const requester = typeof row["requested_by_member_id"] === "string" ? row["requested_by_member_id"] : null;
      if (payload.brief && requester !== null) {
        this.sendMessage(teamId, { from_member_id: requester, kind: "dm", to_member_id: member.id, body: payload.brief }, { fromTool: true });
      }
      result = { member: member as unknown as Record<string, unknown>, brief_sent: Boolean(payload.brief && requester) };
    }
    if (approve && row["kind"] === "acceptance_checks") {
      const payload = parseJsonOrNull(row["payload_json"] as string) as { task_id: string };
      const task = this.store.getTeamTask(payload.task_id);
      if (task !== undefined) {
        this.store.updateTeamTask(task.id, { acceptance_commands_approved: 1, status_reason: null, updated_at: this.now() });
        const workspace = this.isolationRef()?.mainWorkspaceOf(teamId) ?? this.store.getTeam(teamId)?.workspace_path ?? null;
        const checks = (parseJsonOrNull(task.acceptance_checks_json ?? null) as AcceptanceCheck[] | null) ?? [];
        if (workspace) this.rememberAcceptanceCommands(workspace, checks, "approval");
        result = { task_id: task.id, approved_commands: checks.filter((c) => c.kind === "command").length };
      }
    }
    if (approve && row["kind"] === "merge_isolation") {
      const payload = parseJsonOrNull(row["payload_json"] as string) as { task_id: string; isolation_id?: string };
      const isolation = this.isolationRef();
      if (isolation === null) throw invalidTeamState(loc("隔离服务没接线，合并批不了", "The isolation service isn't wired up, so merges can't be approved"), loc("这是服务端装配问题", "That's a server assembly problem"));
      // 真合并。冲突会在这里抛出来给用户看，审批保持 pending——
      // 收拾好主工作区再批一次就行，不用重新走流程。
      const merged = await isolation.mergeIsolation(teamId, payload.task_id,
        payload.isolation_id ? { isolation_id: payload.isolation_id } : {});
      result = { merged: merged as Record<string, unknown> };
    }
    if (approve && row["kind"] === "mission_task") {
      // C2：严格监督下被拦的使命任务，批准后按存的参数真建。依赖
      // 当时也可能在审批里，现在按审批号解析：批了的成真依赖，没批
      // 的明说缺了哪条，不假装依赖还在。
      const payload = parseJsonOrNull(row["payload_json"] as string) as {
        task: Record<string, unknown>; dep_approval_ids?: string[]; blocked_reason?: string | null; key?: string;
      };
      const resolvedDeps = [...((payload.task["depends_on"] as string[] | undefined) ?? [])];
      const missingDeps: string[] = [];
      for (const depApprovalId of payload.dep_approval_ids ?? []) {
        const dep = this.store.db
          .prepare("SELECT status, result_json FROM team_approvals WHERE id = ?")
          .get(depApprovalId) as { status: string; result_json: string | null } | undefined;
        const depResult = dep ? parseJsonOrNull(dep.result_json) as { task_id?: string } | null : null;
        if (dep?.status === "approved" && depResult?.task_id) resolvedDeps.push(depResult.task_id);
        else missingDeps.push(depApprovalId);
      }
      const created = this.createTask(teamId, { ...payload.task, depends_on: resolvedDeps } as never);
      if (payload.blocked_reason) {
        this.store.updateTeamTask(created.id, { status: "blocked", status_reason: payload.blocked_reason, updated_at: this.now() });
      }
      result = { task_id: created.id, title: created.title, missing_dependency_approvals: missingDeps };
    }
    if (approve && result === null && !["spawn_member", "acceptance_checks", "merge_isolation", "mission_task"].includes(String(row["kind"]))) {
      const payload = (parseJsonOrNull(row["payload_json"] as string) as Record<string, unknown> | null) ?? {};
      const executed = this.approvalExecutor === undefined
        ? null
        : await this.approvalExecutor(teamId, String(row["kind"]), payload,
            typeof row["requested_by_member_id"] === "string" ? row["requested_by_member_id"] : null);
      if (executed === null) {
        throw invalidTeamState(loc(`审批类型 ${String(row["kind"])} 没有执行器，批准不了`, `Approval kind ${String(row["kind"])} has no executor, so it can't be approved`), loc("这是服务端装配问题；拒绝它或者先修接线", "That's a server assembly problem; reject it or fix the wiring first"));
      }
      result = executed;
    }
    const resolvedAt = this.now();
    this.store.transaction(() => {
      this.store.db
        .prepare("UPDATE team_approvals SET status = ?, resolved_at = ?, result_json = ? WHERE id = ?")
        .run(approve ? "approved" : "rejected", resolvedAt, result ? JSON.stringify(result) : null, approvalId);
      // 团队页批的也要同步收件箱（收件箱批的进来时那条已 decided，这里只动 pending）。
      this.store.db
        .prepare(
          `UPDATE approval_items SET status = ?, decision = ?, decided_by = 'user',
             decision_reason = '在团队页处理', decided_at = ?, consumed_at = ?, version = version + 1
           WHERE id = ? AND status = 'pending'`,
        )
        .run(approve ? "approved" : "denied", approve ? "allow_once" : "deny", resolvedAt, resolvedAt, approvalId);
    });
    this.emitEvent(teamId, "approval.resolved", { approval_id: approvalId, approved: approve, result });
    return { id: approvalId, status: approve ? "approved" : "rejected", result };
  }

  /**
   * 用户直接介入成员会话：消息进收件箱留痕（已投递已确认，不再触发
   * 一轮），预算由闸按归属反查进团队池。介入是正当能力，只是不许绕过
   * 团队悄悄发生。
   */
  recordIntervention(sessionId: string, text: string, turnId: string): boolean {
    const member = this.store.currentTeamMemberForSession(sessionId);
    if (member === undefined || member.role === "lead") return false;
    const team = this.store.getTeam(member.team_id);
    if (team === undefined) return false;
    const row = this.store.getTeamMember(member.id);
    if (row === undefined) return false;
    this.deliverMessage(team, row, "dm", row, text, {
      clientMessageId: `user-intervention-${turnId}`,
      inReplyTo: null,
      autoReply: false,
      senderKind: "user",
      alreadyDeliveredTurnId: turnId,
    });
    this.emitEvent(member.team_id, "member.intervention", { member_id: member.id, turn_id: turnId });
    return true;
  }

  /** 任务执行尝试列表（04d）：团队与任务都必须存在且归属一致；按 attempt_no 升序。 */
  listAttempts(teamId: string, taskId: string): TeamAttempt[] {
    this.requireTeam(teamId);
    this.requireTask(teamId, taskId);
    return this.store.listTeamAttempts(taskId).map(attemptView);
  }

  /** 团队事件分页（04d）：返回事件、last_seq、head_seq 与是否还有下一页。 */
  listEvents(
    teamId: string,
    afterSeq: number,
    limit: number,
    opts?: { beforeSeq?: number; tail?: boolean },
  ): { events: TeamEvent[]; last_seq: number; first_seq: number | null; head_seq: number; has_more: boolean } {
    this.requireTeam(teamId);
    const headSeq = this.store.headTeamEventSeq(teamId);
    if (opts?.beforeSeq !== undefined || opts?.tail === true) {
      const rows = this.store.listTeamEventsBefore(teamId, opts.beforeSeq ?? null, limit);
      const events = rows.map(teamEventView);
      const firstSeq = rows.length > 0 ? (rows[0] as TeamEventRow).seq : null;
      const lastSeq = rows.length > 0 ? (rows[rows.length - 1] as TeamEventRow).seq : (opts.beforeSeq ?? headSeq);
      const hasMore = firstSeq !== null && this.store.countTeamEventsBefore(teamId, firstSeq) > 0;
      return { events, last_seq: lastSeq, first_seq: firstSeq, head_seq: headSeq, has_more: hasMore };
    }
    const rows = this.store.listTeamEvents(teamId, afterSeq, limit);
    const events = rows.map(teamEventView);
    const firstSeq = rows.length > 0 ? (rows[0] as TeamEventRow).seq : null;
    const lastSeq = rows.length > 0 ? (rows[rows.length - 1] as TeamEventRow).seq : afterSeq;
    const hasMore = this.store.listTeamEvents(teamId, lastSeq, 1).length > 0;
    return { events, last_seq: lastSeq, first_seq: firstSeq, head_seq: headSeq, has_more: hasMore };
  }

  /** D9：WS 断线重放。team_events.seq 全表自增，一个游标够所有团队。 */
  replayEvents(afterSeq: number, limit: number): TeamEvent[] {
    const rows = this.store.db.prepare("SELECT * FROM team_events WHERE seq > ? ORDER BY seq ASC LIMIT ?")
      .all(afterSeq, limit) as unknown as TeamEventRow[];
    return rows.map(teamEventView);
  }
}
