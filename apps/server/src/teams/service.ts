// 团队运行时服务（04a）：团队创建/查询、成员增改、事件记录与订阅。
// 规格：docs/TEAM_RUNTIME_SPEC.md §2 表、§3.2 成员状态、§5 端点语义、§6 错误码。
// 本单不含任务、消息/信箱、暂停恢复、worker。
// 本单（04c）追加：消息发送/收件箱/repair、团队与成员生命周期。
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  ERROR_CODES,
  dispatchRecordSchema,
  honestStateOf,
  type AddTeamMemberBody,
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
  type TeamMember,
  type TeamMemberRole,
  type TeamMemberStatus,
  type TeamMessage,
  type TeamMessageKind,
  type TeamStatus,
  type TeamTask,
  type TeamTaskStatus,
  type TurnError,
} from "@nexuscore/contracts";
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
import { HttpError, unavailableError } from "../errors.js";
import type { CreateSessionInput, InternalSessionOrigin, PatchSessionInput } from "../runtime.js";
import {
  assertAcyclic,
  canRetry,
  deriveInitialStatus,
  normalizeArtifacts,
  normalizeDependsOn,
  normalizeScope,
} from "./board.js";
import { mailboxDir, repairMailbox, writeDelivery, type MailboxFile } from "./mailbox.js";

/** SessionRuntime 的结构子集（测试可传真实 SessionRuntime）。 */
export interface TeamSessionPort {
  listHarnesses(): Promise<HarnessDescriptor[]>;
  getSession(id: string): SessionView;
  createSession(input: CreateSessionInput, internal?: InternalSessionOrigin): Promise<SessionView>;
  patchSession(id: string, patch: PatchSessionInput): Promise<SessionView>;
  cancel(id: string): Promise<{ turn_id: string }>;
}

export interface TeamServiceOptions {
  store: Store;
  dataDir: string;
  runtime: TeamSessionPort;
  now?: () => string;
  newId?: () => string;
}

export function teamView(row: TeamRow): Team {
  return {
    id: row.id,
    name: row.name,
    parent_session_id: row.parent_session_id,
    status: row.status as TeamStatus,
    lead_member_id: row.lead_member_id,
    max_messages: row.max_messages,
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
    in_reply_to_message_id: row.in_reply_to_message_id,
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

function messageInvalid(message: string, hint: string): HttpError {
  return new HttpError(ERROR_CODES.TEAM_MESSAGE_INVALID, message, hint);
}

function taskNotFound(taskId: string): HttpError {
  return new HttpError(ERROR_CODES.TEAM_TASK_NOT_FOUND, `找不到团队任务: ${taskId}`, "检查任务 id");
}

function teamNotFound(teamId: string): HttpError {
  return new HttpError(ERROR_CODES.TEAM_NOT_FOUND, `找不到团队: ${teamId}`, "检查团队 id");
}

function memberNotFound(memberId: string): HttpError {
  return new HttpError(ERROR_CODES.TEAM_MEMBER_NOT_FOUND, `找不到团队成员: ${memberId}`, "检查成员 id");
}

function duplicateName(name: string): HttpError {
  return new HttpError(
    ERROR_CODES.VALIDATION_INVALID_REQUEST,
    `成员名称重复: ${name}`,
    "同一团队内成员名称必须唯一",
  );
}

function invalidTeamState(message: string, hint: string): HttpError {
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

  constructor(options: TeamServiceOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.dataDir = options.dataDir;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
  }

  subscribe(listener: (event: TeamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 追加事件（seq 自增）并广播；监听器抛错不影响主流程。 */
  emitEvent(teamId: string, type: TeamEventType, data: Record<string, unknown>): TeamEvent {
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
        `执行器 ${harnessId} 不存在`,
        "查看 /api/v1/harnesses",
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
      throw invalidTeamState(`团队已 ${team.status}，不能再修改成员`, "团队归档或完成后成员不可再变更");
    }
  }

  async createTeam(body: CreateTeamBody): Promise<{ team: Team; members: TeamMember[] }> {
    // 1. 父会话必须存在（不存在时 runtime 抛 SESSION_NOT_FOUND）。
    this.runtime.getSession(body.parent_session_id);

    // 2. 同一父会话只允许一个活动/暂停中的团队。
    if (this.store.activeTeamsForParent(body.parent_session_id).length > 0) {
      throw new HttpError(
        ERROR_CODES.TEAM_ALREADY_ACTIVE,
        "该父会话已有活动或暂停中的团队",
        "先归档或结束现有团队",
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
        "该父会话已有活动或暂停中的团队",
        "先归档或结束现有团队",
      );
    }
    this.creatingParents.add(parentId);
    /** 已成功创建的成员会话 id，失败时回滚删除。 */
    const createdSessionIds: string[] = [];
    try {
      // 4. 先预检全部执行器，避免半成品。
      for (const spec of specs) {
        await this.requireHarness(spec.harness_id);
      }

      // 5. 逐个建会话。C7：成员继承父会话的使命归属和工作区——以前
      // mission_id 没带，使命团队成员漏进普通列表、提取还写进用户作用域。
      const parent = this.store.getSession(body.parent_session_id);
      const missionId = parent?.mission_id ?? null;
      const teamId = this.newId();
      const now = this.now();
      const sessions: SessionView[] = [];
      for (const spec of specs) {
        const session = await this.runtime.createSession(
          {
            harness: spec.harness_id,
            title: `${body.name} · ${spec.name}`,
            harness_slot: spec.harness_slot,
            harness_profile: spec.harness_profile,
            model: spec.model,
            effort: spec.effort,
            permission_mode: spec.permission_mode,
            workspace_path: parent?.workspace_path ?? null,
          },
          missionId !== null
            ? { missionId, kind: "mission_member" }
            : { kind: "team_member" },
        );
        createdSessionIds.push(session.id);
        sessions.push(session);
      }

      const teamRow: TeamRow = {
        id: teamId,
        name: body.name,
        parent_session_id: body.parent_session_id,
        status: "active",
        lead_member_id: null,
        max_messages: body.max_messages ?? 500,
        created_at: now,
        updated_at: now,
      };

      const memberRows: TeamMemberRow[] = specs.map((spec, index) => {
        const session = sessions[index] as SessionView;
        const scope = normalizeScope(spec.writable_scope);
        return {
          id: this.newId(),
          team_id: teamId,
          name: spec.name,
          role: index === 0 ? "lead" : "member",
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
          created_at: now,
          updated_at: now,
        };
      });

      const leadMemberId = (memberRows[0] as TeamMemberRow).id;

      this.store.transaction(() => {
        this.store.insertTeam(teamRow);
        for (const row of memberRows) {
          this.store.insertTeamMember(row);
        }
        this.store.updateTeam(teamId, { lead_member_id: leadMemberId });
      });

      const latestTeam = this.requireTeam(teamId);
      this.emitEvent(teamId, "team.created", { team: teamView(latestTeam) });
      const views = memberRows.map((row) => memberView(this.store.getTeamMember(row.id) ?? row));
      for (const view of views) {
        this.emitEvent(teamId, "member.created", { member: view });
      }

      return { team: teamView(this.requireTeam(teamId)), members: views };
    } catch (error) {
      // 中途失败：删除本次已建但未挂到团队上的会话，避免留孤儿。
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
    return this.store.listTeams(parentSessionId).map(teamView);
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

  async addMember(teamId: string, spec: AddTeamMemberBody): Promise<TeamMember> {
    const team = this.requireTeam(teamId);
    this.assertTeamMutable(team);

    if (this.store.findTeamMemberByName(teamId, spec.name) !== undefined) {
      throw duplicateName(spec.name);
    }

    await this.requireHarness(spec.harness_id);

    // C7：这个团队是某个使命的团队时，新成员一出生就带使命归属；
    // 工作区跟父会话走，项目绑定才认得准。
    const missionRow = this.store.db
      .prepare("SELECT id FROM missions WHERE team_id = ? ORDER BY created_at ASC LIMIT 1")
      .get(teamId) as { id: string } | undefined;
    const parent = this.store.getSession(team.parent_session_id);
    const missionId = missionRow?.id ?? parent?.mission_id ?? null;
    const session = await this.runtime.createSession(
      {
        harness: spec.harness_id,
        title: `${team.name} · ${spec.name}`,
        harness_slot: spec.harness_slot,
        harness_profile: spec.harness_profile,
        model: spec.model,
        effort: spec.effort,
        permission_mode: spec.permission_mode,
        workspace_path: parent?.workspace_path ?? null,
      },
      missionId !== null ? { missionId, kind: "mission_member" } : { kind: "team_member" },
    );

    try {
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
        status: team.status === "paused" ? "suspended" : "idle",
        session_id: session.id,
        last_error_json: null,
        created_at: now,
        updated_at: now,
      };
      this.store.insertTeamMember(row);

      const view = memberView(this.store.getTeamMember(row.id) ?? row);
      this.emitEvent(teamId, "member.created", { member: view });
      return view;
    } catch (error) {
      // 成员行没落库：删除刚建的会话，避免留孤儿。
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
      if (patch.harness_id !== undefined && patch.harness_id !== member.harness_id) {
        const session = this.runtime.getSession(member.session_id);
        // 锁的时机改到了拿到原生 ID / 轮次成功（BUG-A3-4），所以正在跑
        // 但还没锁的会话也要拦在这里，不然会先撞上新家的登录检查，
        // 报错指错方向。
        if (session.harness_locked || session.status === "running") {
          throw invalidTeamState("成员会话已开始使用，不能更换执行器", "新建成员代替");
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
        "父会话不一致",
        "请求里的 parent_session_id 与团队所属父会话不符",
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
    if (task.status === "succeeded" || task.status === "failed" || task.status === "cancelled") {
      throw invalidTeamState(`任务已 ${task.status}，不能再修改`, "终态任务不可再变更");
    }
  }

  /** 新建任务（04b）：依赖规整 + 环检测 + 初始状态推导。 */
  createTask(teamId: string, body: CreateTeamTaskBody): TeamTask {
    const team = this.requireTeam(teamId);
    if (team.status === "archived" || team.status === "completed") {
      throw invalidTeamState(`团队已 ${team.status}，不能再新建任务`, "团队归档或完成后任务不可再变更");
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
      created_by_member_id: null,
      created_at: now,
      updated_at: now,
      started_at: null,
      ended_at: null,
      auto_dispatch: autoDispatch ? 1 : 0,
    };
    this.store.insertTeamTask(row);
    const view = taskView(row);
    this.emitEvent(teamId, "task.created", { task: view });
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

    columns.updated_at = now;
    this.store.updateTeamTask(taskId, columns);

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
    const oldStatus = task.status as TeamTaskStatus;

    const active = this.store
      .listTeamAttemptsByStatus(teamId, ["queued", "starting", "running"])
      .filter((a) => a.task_id === taskId);
    for (const attempt of active) {
      try {
        await this.runtime.cancel(attempt.session_id);
      } catch {
        // 会话可能已不在运行，忽略。
      }
      this.store.updateTeamAttempt(attempt.id, { status: "cancelled", ended_at: now });
      this.emitEvent(teamId, "attempt.status", {
        attempt_id: attempt.id,
        task_id: taskId,
        member_id: attempt.member_id,
        status: "cancelled",
      });
    }

    this.store.updateTeamTask(taskId, { status: "cancelled", ended_at: now, updated_at: now });
    const latest = this.store.getTeamTask(taskId) ?? task;
    const view = taskView(latest);
    this.emitEvent(teamId, "task.status", { task: view, from: oldStatus, to: "cancelled" });
    return view;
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
      throw invalidTeamState(`团队已 ${team.status}，不能再变更`, "团队归档或完成后不可再变更");
    }
    return team;
  }

  /** 落盘 + 写库 + 事件（先写文件、后写库；失败时尽力清理本次已写入的文件）。 */
  private deliverMessage(
    team: TeamRow,
    from: TeamMemberRow,
    kind: TeamMessageKind,
    to: TeamMemberRow | null,
    body: string,
    opts: { clientMessageId: string | null; inReplyTo: string | null; autoReply: boolean },
  ): { message: TeamMessage; deliveries: TeamDelivery[] } {
    const teamId = team.id;
    const recipients =
      kind === "dm"
        ? [to as TeamMemberRow]
        : this.store.listTeamMembers(teamId).filter((m) => m.id !== from.id);

    const messageId = this.newId();
    const now = this.now();
    const written: Array<{ recipientId: string; row: TeamDeliveryRow }> = [];

    let messageRow: TeamMessageRow;
    try {
      for (const recipient of recipients) {
        const seq = this.store.nextTeamDeliverySeq(recipient.id);
        const deliveryId = this.newId();
        const payload: MailboxFile = {
          delivery_id: deliveryId,
          seq,
          message_id: messageId,
          from_member_id: from.id,
          kind,
          body,
          auto_reply: opts.autoReply,
          created_at: now,
        };
        const fileRel = writeDelivery(this.dataDir, teamId, recipient.id, payload);
        written.push({
          recipientId: recipient.id,
          row: {
            id: deliveryId,
            team_id: teamId,
            message_id: messageId,
            recipient_member_id: recipient.id,
            seq,
            status: "pending",
            delivered_at: null,
            delivered_turn_id: null,
            validation_error: null,
            file_rel: fileRel,
            created_at: now,
          },
        });
      }

      messageRow = {
        id: messageId,
        client_message_id: opts.clientMessageId,
        team_id: teamId,
        from_member_id: from.id,
        kind,
        to_member_id: kind === "dm" ? (to as TeamMemberRow).id : null,
        body,
        auto_reply: opts.autoReply ? 1 : 0,
        in_reply_to_message_id: opts.inReplyTo,
        created_at: now,
      };

      this.store.transaction(() => {
        this.store.insertTeamMessage(messageRow);
        for (const item of written) {
          this.store.insertTeamDelivery(item.row);
        }
      });
    } catch (error) {
      for (const item of written) {
        try {
          rmSync(join(mailboxDir(this.dataDir, teamId, item.recipientId), item.row.file_rel), {
            force: true,
          });
        } catch {
          // 清理失败不影响抛错。
        }
      }
      throw error;
    }

    const message = messageView(messageRow);
    const deliveries = written.map((item) => deliveryView(item.row));
    this.emitEvent(teamId, "message.created", { message, deliveries });
    for (const delivery of deliveries) {
      this.emitEvent(teamId, "delivery.updated", { delivery });
    }
    return { message, deliveries };
  }

  /** 发送消息（dm / broadcast），支持 client_message_id 幂等。 */
  sendMessage(
    teamId: string,
    body: SendTeamMessageBody,
  ): { message: TeamMessage; deliveries: TeamDelivery[]; deduped: boolean } {
    const team = this.requireTeam(teamId);
    if (team.status === "archived" || team.status === "completed") {
      throw invalidTeamState(`团队已 ${team.status}，不能再发送消息`, "团队归档或完成后不可再发消息");
    }

    const fromMember = this.store.getTeamMember(body.from_member_id);
    if (fromMember === undefined || fromMember.team_id !== teamId) {
      throw messageInvalid("发送者不是该团队成员", "from_member_id 必须是本团队成员");
    }

    let to: TeamMemberRow | null = null;
    if (body.kind === "dm") {
      const toId = body.to_member_id;
      if (typeof toId !== "string" || toId.length === 0) {
        throw messageInvalid("dm 必须指定收件人", "to_member_id 不能为空");
      }
      const candidate = this.store.getTeamMember(toId);
      if (candidate === undefined || candidate.team_id !== teamId) {
        throw messageInvalid("收件人不是该团队成员", "to_member_id 必须是本团队成员");
      }
      if (candidate.id === fromMember.id) {
        throw messageInvalid("不能给自己发私信", "to_member_id 必须不同于 from_member_id");
      }
      to = candidate;
    } else if (body.to_member_id !== undefined && body.to_member_id !== null) {
      throw messageInvalid("广播不能指定收件人", "广播的 to_member_id 必须为空");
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

    if (this.store.countTeamMessages(teamId) >= team.max_messages) {
      throw new HttpError(
        ERROR_CODES.TEAM_LIMIT_EXCEEDED,
        `团队消息数已达上限（${team.max_messages}）`,
        "归档团队或提高 max_messages",
      );
    }

    const result = this.deliverMessage(team, fromMember, body.kind, to, body.body, {
      clientMessageId,
      inReplyTo: body.in_reply_to_message_id ?? null,
      autoReply: false,
    });
    return { ...result, deduped: false };
  }

  /** 自动回复：作为 dm 走同样的校验/限额/落盘/事件流程。 */
  sendAutoReply(
    teamId: string,
    input: {
      from_member_id: string;
      to_member_id: string;
      body: string;
      in_reply_to_message_id?: string | null;
    },
  ): { message: TeamMessage; deliveries: TeamDelivery[] } {
    const team = this.requireTeam(teamId);
    if (team.status === "archived" || team.status === "completed") {
      throw invalidTeamState(`团队已 ${team.status}，不能再发送消息`, "团队归档或完成后不可再发消息");
    }

    const fromMember = this.store.getTeamMember(input.from_member_id);
    if (fromMember === undefined || fromMember.team_id !== teamId) {
      throw messageInvalid("发送者不是该团队成员", "from_member_id 必须是本团队成员");
    }
    const to = this.store.getTeamMember(input.to_member_id);
    if (to === undefined || to.team_id !== teamId) {
      throw messageInvalid("收件人不是该团队成员", "to_member_id 必须是本团队成员");
    }
    if (to.id === fromMember.id) {
      throw messageInvalid("不能给自己发私信", "to_member_id 必须不同于 from_member_id");
    }
    if (input.body.trim() === "") {
      throw messageInvalid("消息内容不能为空", "body 不能为空白字符串");
    }

    if (this.store.countTeamMessages(teamId) >= team.max_messages) {
      throw new HttpError(
        ERROR_CODES.TEAM_LIMIT_EXCEEDED,
        `团队消息数已达上限（${team.max_messages}）`,
        "归档团队或提高 max_messages",
      );
    }

    return this.deliverMessage(team, fromMember, "dm", to, input.body, {
      clientMessageId: null,
      inReplyTo: input.in_reply_to_message_id ?? null,
      autoReply: true,
    });
  }

  /** 收件箱：deliveries 按收件人过滤，cursor 为该成员全部投递的最大 seq。 */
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
    const all = this.store.listTeamDeliveries(teamId, { recipientMemberId: memberId });
    const cursor = all.reduce((max, row) => (row.seq > max ? row.seq : max), 0);
    return { deliveries: rows.map(deliveryView), cursor };
  }

  /** 修复隔离区：合法文件移回收件箱，对应 quarantined 行恢复 pending。 */
  repairInbox(teamId: string, memberId: string): { repaired: number; remaining: number } {
    this.requireTeam(teamId);
    this.requireMember(teamId, memberId);

    const { repaired, remaining } = repairMailbox(this.dataDir, teamId, memberId);
    if (repaired.length > 0) {
      const rows = this.store.listTeamDeliveries(teamId, { recipientMemberId: memberId });
      for (const name of repaired) {
        const row = rows.find((r) => r.file_rel === name);
        if (row !== undefined && row.status === "quarantined") {
          this.store.updateTeamDelivery(row.id, { status: "pending", validation_error: null });
          const latest = this.store.getTeamDelivery(row.id) ?? row;
          this.emitEvent(teamId, "delivery.updated", { delivery: deliveryView(latest) });
        }
      }
    }
    this.emitEvent(teamId, "mailbox.repaired", {
      member_id: memberId,
      repaired: repaired.length,
      remaining: remaining.length,
    });
    return { repaired: repaired.length, remaining: remaining.length };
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
      this.emitEvent(teamId, "attempt.status", {
        attempt_id: attempt.id,
        task_id: attempt.task_id,
        member_id: attempt.member_id,
        status,
      });
    }
  }

  /** running 任务回到 ready（可重试）或 failed（重试用尽）。 */
  private requeueRunningTask(teamId: string, task: TeamTaskRow, now: string): void {
    const next: TeamTaskStatus = canRetry(task) ? "ready" : "failed";
    this.store.updateTeamTask(task.id, {
      status: next,
      ended_at: next === "failed" ? now : null,
      updated_at: now,
    });
    const latest = this.store.getTeamTask(task.id) ?? task;
    this.emitEvent(teamId, "task.status", { task: taskView(latest), from: "running", to: next });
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
      throw invalidTeamState(`团队当前为 ${team.status}，不能暂停`, "只有活动中的团队可以暂停");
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
      throw invalidTeamState(`团队当前为 ${team.status}，不能恢复`, "只有暂停中的团队可以恢复");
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
      throw invalidTeamState(`团队已 ${team.status}，不能再归档`, "归档或完成的团队不可再归档");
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
      if (task.status === "running") {
        this.store.updateTeamTask(task.id, { status: "cancelled", ended_at: now, updated_at: now });
        const latest = this.store.getTeamTask(task.id) ?? task;
        this.emitEvent(teamId, "task.status", {
          task: taskView(latest),
          from: "running",
          to: "cancelled",
        });
      }
    }

    for (const member of this.store.listTeamMembers(teamId)) {
      if (member.status !== "stopped") {
        this.setMemberStatus(teamId, member, "stopped", now);
      }
    }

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
      throw invalidTeamState(`成员当前为 ${member.status}，不能暂停`, "已暂停或已停止的成员不可再暂停");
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
      throw invalidTeamState("团队处于暂停状态，先恢复团队", "先调用 resumeTeam 再恢复成员");
    }
    if (member.status !== "suspended") {
      throw invalidTeamState(`成员当前为 ${member.status}，不能恢复`, "只有暂停中的成员可以恢复");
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
        `成员当前为 ${member.status}，不能重置`,
        "只有 failed / unavailable / stopped 的成员可以重置",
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
  ): { events: TeamEvent[]; last_seq: number; head_seq: number; has_more: boolean } {
    this.requireTeam(teamId);
    const rows = this.store.listTeamEvents(teamId, afterSeq, limit);
    const events = rows.map(teamEventView);
    const lastSeq = rows.length > 0 ? (rows[rows.length - 1] as TeamEventRow).seq : afterSeq;
    const headSeq = this.store.headTeamEventSeq(teamId);
    const hasMore = this.store.listTeamEvents(teamId, lastSeq, 1).length > 0;
    return { events, last_seq: lastSeq, head_seq: headSeq, has_more: hasMore };
  }
}
