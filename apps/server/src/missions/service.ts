// CT1 使命服务（CT1-BE-02a）：生命周期 / 契约版本 / 事件与视图。
// 规格：docs/CT1_SPEC.md §1（状态机）、§3.1（视图与事件）、§3.2（生命周期）、§3.3（供 worker 的辅助方法）。
// 本单不含 worker（CT1-BE-02b）；周期相关方法先实现并导出，供 worker 直接调用。
import { randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  agentSchema,
  missionContractSchema,
  missionCycleSchema,
  missionDetailSchema,
  missionEventSchema,
  missionEventsPageSchema,
  missionRevisionSchema,
  missionSchema,
  policyConfigSchema,
  policyRevisionSchema,
  scheduleSchema,
  triggerEventSchema,
  type CreateMissionBody,
  type Mission,
  type MissionActionBody,
  type MissionContract,
  type MissionCycle,
  type MissionDetail,
  type MissionEvent,
  type MissionEventsPage,
  type MissionEventType,
  type MissionRevision,
  type MissionStatus,
  type PatchMissionContractBody,
  type PolicyRevision,
  type Schedule,
  type TriggerEvent,
  type WakeMissionBody,
  type WakeMissionResponse,
} from "@nexuscore/contracts";
import type {
  MissionCycleRow,
  MissionEventRow,
  MissionRevisionRow,
  MissionRow,
  PolicyRevisionRow,
  ScheduleRow,
  Store,
  TriggerEventRow,
} from "../db.js";
import { HttpError } from "../errors.js";
import { ensureProject } from "../work/projects.js";
import { loc } from "@nexuscore/contracts";
import { redactDeep } from "../tool-bridge/redact.js";

/** 供 app 选项注入的可控时钟 / id 生成器（与 M4 服务同风格）。 */
export interface MissionWiringOptions {
  now?: () => string;
  newId?: () => string;
}

/** MissionService 构造参数。 */
export interface MissionWiring extends MissionWiringOptions {
  store: Store;
  dataDir: string;
  /**
   * C6：暂停/停止时真取消在跑轮次的口（runtime.cancelAll）。
   * 没接线时（裸建服务的单测）只改库，app 永远接。
   */
  cancelTurns?: (sessionIds: readonly string[]) => Promise<{
    cancelled: { session_id: string; turn_id: string }[];
    failed: { session_id: string; error: string }[];
  }>;
}

/** 追加事件的可选项。 */
export interface AppendEventOptions {
  cycleId?: string;
  taskId?: string;
  agentId?: string;
  dedupeKey?: string;
  visibility?: "mission" | "user";
}

function parseJson(raw: string): unknown {
  return JSON.parse(raw) as unknown;
}

/** 使命行 → 契约视图（contract_json 经 missionContractSchema 解析）。 */
export function missionView(row: MissionRow): Mission {
  const contract = missionContractSchema.parse(parseJson(row.contract_json));
  let leadConfig: { session_id?: string; rehearsal?: boolean; harness_id?: string } | null = null;
  if (row.lead_config_json) {
    try { leadConfig = JSON.parse(row.lead_config_json); } catch { leadConfig = null; }
  }
  return missionSchema.parse({
    id: row.id,
    owner_id: row.owner_id,
    title: row.title,
    status: row.status,
    current_version: row.current_version,
    contract,
    lead_agent_id: row.lead_agent_id,
    team_id: row.team_id,
    lead_mode: row.lead_mode ?? null,
    lead_session_id: leadConfig?.session_id ?? null,
    rehearsal: leadConfig?.rehearsal === true || leadConfig?.harness_id === "mock",
    workspace_path: row.workspace_path ?? null,
    project_id: row.project_id ?? null,
    next_wake_at: row.next_wake_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at,
  });
}

/** 契约修订行 → 视图。 */
export function revisionView(row: MissionRevisionRow): MissionRevision {
  return missionRevisionSchema.parse({
    id: row.id,
    mission_id: row.mission_id,
    version: row.version,
    contract: parseJson(row.contract_json),
    change_summary: row.change_summary,
    approved_by: row.approved_by,
    effective_at: row.effective_at,
    created_at: row.created_at,
  });
}

/** 周期行 → 视图（checkpoint_json 不在契约里，不外泄）。 */
export function cycleView(row: MissionCycleRow): MissionCycle {
  return missionCycleSchema.parse({
    id: row.id,
    mission_id: row.mission_id,
    cycle_no: row.cycle_no,
    trigger_kind: row.trigger_kind,
    trigger_event_id: row.trigger_event_id,
    status: row.status,
    summary: row.summary,
    lease_owner: row.lease_owner,
    lease_expires_at: row.lease_expires_at,
    started_at: row.started_at,
    ended_at: row.ended_at,
    created_at: row.created_at,
  });
}

/** 调度行 → 视图。 */
export function scheduleView(row: ScheduleRow): Schedule {
  return scheduleSchema.parse({
    id: row.id,
    mission_id: row.mission_id,
    kind: row.kind,
    status: row.status,
    next_wake_at: row.next_wake_at,
    timezone: row.timezone,
    interval_seconds: row.interval_seconds,
    reason: row.reason,
    created_by_agent_id: row.created_by_agent_id,
    dedupe_key: row.dedupe_key,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}

/** 触发事件行 → 视图（payload_json 解析为 payload）。 */
export function triggerView(row: TriggerEventRow): TriggerEvent {
  return triggerEventSchema.parse({
    id: row.id,
    mission_id: row.mission_id,
    kind: row.kind,
    source: row.source,
    dedupe_key: row.dedupe_key,
    payload: parseJson(row.payload_json),
    status: row.status,
    cycle_id: row.cycle_id,
    received_at: row.received_at,
    processed_at: row.processed_at,
  });
}

/** 策略修订行 → 视图。 */
export function policyView(row: PolicyRevisionRow): PolicyRevision {
  return policyRevisionSchema.parse({
    id: row.id,
    mission_id: row.mission_id,
    version: row.version,
    config: parseJson(row.config_json),
    created_by: row.created_by,
    effective_at: row.effective_at,
    created_at: row.created_at,
  });
}

/** 使命事件行 → 视图。 */
export function missionEventView(row: MissionEventRow): MissionEvent {
  return missionEventSchema.parse({
    id: row.id,
    mission_id: row.mission_id,
    seq: row.seq,
    cycle_id: row.cycle_id,
    task_id: row.task_id,
    agent_id: row.agent_id,
    type: row.type,
    data: parseJson(row.data_json),
    dedupe_key: row.dedupe_key,
    schema_version: row.schema_version,
    visibility: row.visibility,
    created_at: row.created_at,
  });
}

/** 允许 PATCH 契约的状态。 */
const PATCHABLE_STATES: readonly MissionStatus[] = ["draft", "ready", "sleeping", "paused"];
/** 允许 pause 的状态。 */
const PAUSABLE_STATES: readonly MissionStatus[] = [
  "ready",
  "running",
  "sleeping",
  "waiting_approval",
  "budget_blocked",
];
/** 允许 wake 的状态。 */
const WAKEABLE_STATES: readonly MissionStatus[] = ["ready", "sleeping"];

export class MissionService {
  private readonly store: Store;
  private readonly dataDir: string;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly listeners = new Set<(event: MissionEvent) => void>();
  private cancelTurns: MissionWiring["cancelTurns"];

  constructor(options: MissionWiring) {
    this.store = options.store;
    this.dataDir = options.dataDir;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
    this.cancelTurns = options.cancelTurns;
  }

  /** app 在 runtime 建好后接进来（构造顺序上 missions 在 runtime 之后，通常直接传）。 */
  attachTurnCanceller(cancel: NonNullable<MissionWiring["cancelTurns"]>): void {
    this.cancelTurns = cancel;
  }

  /**
   * C6：使命暂停/停止要真停。以前只改数据库——lead 这一轮照跑完、
   * 团队任务照干，和团队暂停真杀成员完全不一致，最坑人。现在先
   * 收集这个使命的全部会话（lead 本人、成员、审查员都带 mission_id），
   * 逐轮取消，结果进事件对账：已花费用照常入账，未完成如实标。
   */
  private async stopLiveTurns(missionId: string): Promise<{ cancelled: unknown[]; failed: unknown[] }> {
    if (this.cancelTurns === undefined) return { cancelled: [], failed: [] };
    const sessions = new Set<string>();
    for (const row of this.store.db
      .prepare("SELECT id FROM sessions WHERE mission_id = ?")
      .all(missionId) as unknown as { id: string }[]) sessions.add(row.id);
    // B15 那半边：团队成员的会话不一定带 mission_id，按成员表再收一遍，
    // 否则暂停停了 lead、成员还在烧钱。
    const mission = this.store.getMission(missionId);
    if (mission?.team_id) {
      for (const member of this.store.listTeamMembers(mission.team_id)) sessions.add(member.session_id);
    }
    if (sessions.size === 0) return { cancelled: [], failed: [] };
    return this.cancelTurns([...sessions]);
  }

  /** 数据目录（worker 后续可能需要；本单只保存）。 */
  get dir(): string {
    return this.dataDir;
  }

  // ── 行访问 ──────────────────────────────────────────────────────────

  getMissionRow(id: string): MissionRow | undefined {
    return this.store.getMission(id);
  }

  requireMissionRow(id: string): MissionRow {
    const row = this.store.getMission(id);
    if (row === undefined) {
      throw new HttpError(ERROR_CODES.MISSION_NOT_FOUND, loc(`使命不存在: ${id}`, `Mission doesn't exist: ${id}`));
    }
    return row;
  }

  private requireState(row: MissionRow, allowed: readonly MissionStatus[], action: string): void {
    if (!(allowed as readonly string[]).includes(row.status)) {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        loc(`使命当前状态 ${row.status} 不允许 ${action}`, `The mission's current status ${row.status} doesn't allow ${action}`),
        loc(`允许的状态：${allowed.join("/")}`, `Allowed statuses: ${allowed.join("/")}`),
      );
    }
  }

  private latestMissionRow(id: string): MissionRow {
    return this.requireMissionRow(id);
  }

  // ── 事件 ────────────────────────────────────────────────────────────

  /** 追加一条使命事件；dedupeKey 命中时返回既有事件（不写不广播）。 */
  appendEvent(
    missionId: string,
    type: MissionEventType,
    data: Record<string, unknown>,
    opts?: AppendEventOptions,
  ): MissionEvent {
    if (opts?.dedupeKey !== undefined) {
      const existing = this.store.findMissionEventByDedupe(missionId, opts.dedupeKey);
      if (existing !== undefined) return missionEventView(existing);
    }
    const seq = this.store.headMissionEventSeq(missionId) + 1;
    const row: MissionEventRow = {
      id: this.newId(),
      mission_id: missionId,
      seq,
      cycle_id: opts?.cycleId ?? null,
      task_id: opts?.taskId ?? null,
      agent_id: opts?.agentId ?? null,
      type,
      // C5：使命事件先脱敏再落库。
      data_json: JSON.stringify(redactDeep(data)),
      dedupe_key: opts?.dedupeKey ?? null,
      schema_version: 1,
      visibility: opts?.visibility ?? "mission",
      created_at: this.now(),
    };
    this.store.insertMissionEvent(row);
    const view = missionEventView(row);
    for (const listener of this.listeners) listener(view);
    return view;
  }

  /** 订阅使命事件；返回取消订阅函数。 */
  subscribe(listener: (event: MissionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 事件分页（after_seq 之后 limit 条；多取一条判断 has_more）。 */
  listEvents(
    missionId: string,
    query: { after_seq: number; limit: number; before_seq?: number | undefined; tail?: boolean | undefined },
  ): MissionEventsPage {
    this.requireMissionRow(missionId);
    const headSeq = this.store.headMissionEventSeq(missionId);
    if (query.before_seq !== undefined || query.tail === true) {
      const rows = this.store.listMissionEventsBefore(missionId, query.before_seq ?? null, query.limit);
      const firstSeq = rows.length > 0 ? rows[0]!.seq : null;
      const lastSeq = rows.length > 0 ? rows[rows.length - 1]!.seq : (query.before_seq ?? headSeq);
      const hasMore = firstSeq !== null && this.store.countMissionEventsBefore(missionId, firstSeq) > 0;
      return missionEventsPageSchema.parse({
        events: rows.map((row) => missionEventView(row)),
        last_seq: lastSeq,
        first_seq: firstSeq,
        head_seq: headSeq,
        has_more: hasMore,
      });
    }
    const rows = this.store.listMissionEvents(missionId, query.after_seq, query.limit + 1);
    const hasMore = rows.length > query.limit;
    const slice = rows.slice(0, query.limit);
    const firstSeq = slice.length > 0 ? slice[0]!.seq : null;
    const lastSeq = slice.length > 0 ? slice[slice.length - 1]!.seq : query.after_seq;
    return missionEventsPageSchema.parse({
      events: slice.map((row) => missionEventView(row)),
      last_seq: lastSeq,
      first_seq: firstSeq,
      head_seq: headSeq,
      has_more: hasMore,
    });
  }

  /** D9：WS 断线重放。使命 seq 只在单个使命内递增，游标必须按使命给。 */
  replayEvents(cursors: Record<string, number>, limitPerMission = 1000): MissionEvent[] {
    const out: MissionEvent[] = [];
    for (const [missionId, after] of Object.entries(cursors)) {
      if (this.store.getMission(missionId) === undefined) continue;
      out.push(...this.store.listMissionEvents(missionId, after, limitPerMission).map(missionEventView));
    }
    return out;
  }

  // ── 详情 ────────────────────────────────────────────────────────────

  getDetail(id: string): MissionDetail {
    const row = this.requireMissionRow(id);
    const agents = this.store.listAgents(id).map((agent) =>
      agentSchema.parse({
        id: agent.id,
        mission_id: agent.mission_id,
        role: agent.role,
        name: agent.name,
        status: agent.status,
        behavior_tendency: agent.behavior_tendency ?? null,
        memory_scope: agent.memory_scope,
        current_binding_id: agent.current_binding_id ?? null,
        created_at: agent.created_at,
        updated_at: agent.updated_at,
      }),
    );
    const schedules = this.store.listSchedules(id).map((schedule) => scheduleView(schedule));
    const cycles = this.store.listMissionCycles(id);
    const running = cycles.filter((cycle) => cycle.status === "running");
    const activeCycle = running.length > 0 ? running[running.length - 1]! : null;
    const latestCycle = cycles.length > 0 ? cycles[cycles.length - 1]! : null;
    return missionDetailSchema.parse({
      mission: missionView(row),
      agents,
      schedules,
      active_cycle: activeCycle === null ? null : cycleView(activeCycle),
      latest_cycle: latestCycle === null ? null : cycleView(latestCycle),
    });
  }

  listMissions(query?: { status?: MissionStatus; limit?: number }): Mission[] {
    const rows = this.store.listMissions(query?.status !== undefined ? { status: query.status } : undefined);
    return rows.slice(0, query?.limit ?? 50).map((row) => missionView(row));
  }

  // ── 创建 ────────────────────────────────────────────────────────────

  createMission(body: CreateMissionBody): MissionDetail {
    // B11：lead/budget 是创建参数不是契约字段，进契约前先剥掉。
    // lead 绑定和预算落库由 entrance 编排（要异步建会话），这里只
    // 把选择存进 lead_config_json，草稿也不会丢了用户的选择。
    const { lead, budget: _budget, ...contractBody } = body;
    const contract = missionContractSchema.parse(contractBody);
    const id = this.newId();
    const ts = this.now();
    const contractJson = JSON.stringify(contract);
    // D5：没明写工作区就继承 lead 会话的，会话/团队/使命认同一个项目。
    const leadSession = lead?.session_id ? this.store.getSession(lead.session_id) : undefined;
    const missionWorkspace = lead?.workspace_path ?? leadSession?.workspace_path ?? null;

    this.store.insertMission({
      id,
      owner_id: "owner",
      title: contract.title,
      status: "draft",
      current_version: 1,
      contract_json: contractJson,
      lead_agent_id: null,
      team_id: null,
      next_wake_at: null,
      created_at: ts,
      updated_at: ts,
      archived_at: null,
      lead_mode: lead?.mode ?? null,
      lead_config_json: lead === undefined ? null : JSON.stringify(lead),
      workspace_path: missionWorkspace,
      project_id: missionWorkspace ? ensureProject(this.store, missionWorkspace)?.id ?? null : null,
    });

    const leadAgentId = this.newId();
    this.store.insertAgent({
      id: leadAgentId,
      mission_id: id,
      role: "lead",
      name: "主 Agent",
      status: "active",
      behavior_tendency: contract.behavior_tendency,
      memory_scope: "mission",
      current_binding_id: null,
      created_at: ts,
      updated_at: ts,
    });
    this.store.updateMission(id, { lead_agent_id: leadAgentId });

    this.store.insertMissionRevision({
      id: this.newId(),
      mission_id: id,
      version: 1,
      contract_json: contractJson,
      change_summary: "初始契约",
      approved_by: null,
      effective_at: ts,
      created_at: ts,
    });

    this.store.insertPolicyRevision({
      id: this.newId(),
      mission_id: id,
      version: 1,
      config_json: JSON.stringify(this.policyConfigOf(contract)),
      created_by: "user",
      effective_at: ts,
      created_at: ts,
    });

    this.appendEvent(id, "mission.created", { mission: missionView(this.latestMissionRow(id)) });
    return this.getDetail(id);
  }

  private policyConfigOf(contract: MissionContract): Record<string, unknown> {
    return {
      decision_authority: contract.decision_authority,
      behavior_tendency: contract.behavior_tendency,
      resource_strategy: contract.resource_strategy,
      overrides: {},
    };
  }

  /** B1：当前策略（预设 + 覆盖项）和修订历史。以前 overrides 永远空对象，没有任何读写面。 */
  getPolicy(id: string): { config: unknown; revisions: PolicyRevision[] } {
    const row = this.requireMissionRow(id);
    const revisions = this.store.listPolicyRevisions(id);
    const config = revisions.length > 0
      ? policyConfigSchema.parse(parseJson(revisions[revisions.length - 1]!.config_json))
      : this.policyConfigOf(missionContractSchema.parse(parseJson(row.contract_json)));
    return { config, revisions: revisions.map(policyView) };
  }

  /**
   * B1：逐动作覆盖。传 null 清掉一条，回到预设矩阵。校验走契约
   * schema 本身（永远要审批的不能设 allow、只读不能 deny），不另写
   * 一份会漂移的规则。每次改动都是一条新修订，历史查得回。
   */
  setPolicyOverrides(id: string, patch: Record<string, string | null>): { config: unknown; version: number } {
    this.requireMissionRow(id);
    const current = this.getPolicy(id).config as { overrides: Record<string, string> } & Record<string, unknown>;
    const overrides = { ...current.overrides };
    for (const [action, decision] of Object.entries(patch)) {
      if (decision === null) delete overrides[action]; else overrides[action] = decision;
    }
    const parsed = policyConfigSchema.safeParse({ ...current, overrides });
    if (!parsed.success) {
      throw new HttpError(ERROR_CODES.POLICY_INVALID,
        loc("这份策略覆盖不合法", "That policy override isn't valid"),
        loc(parsed.error.issues.map((i) => i.message).join("；"), parsed.error.issues.map((i) => i.message).join("; ")));
    }
    const ts = this.now();
    const revisions = this.store.listPolicyRevisions(id);
    const version = (revisions[revisions.length - 1]?.version ?? 0) + 1;
    const revision: PolicyRevisionRow = { id: this.newId(), mission_id: id, version,
      config_json: JSON.stringify(parsed.data), created_by: "user", effective_at: ts, created_at: ts };
    this.store.insertPolicyRevision(revision);
    this.appendEvent(id, "policy.updated", { policy: policyView(revision) });
    return { config: parsed.data, version };
  }

  // ── 契约修订 ────────────────────────────────────────────────────────

  patchContract(id: string, body: PatchMissionContractBody): MissionDetail {
    const row = this.requireMissionRow(id);
    this.requireState(row, PATCHABLE_STATES, "修订契约");
    if (body.base_version !== row.current_version) {
      throw new HttpError(
        ERROR_CODES.MISSION_VERSION_CONFLICT,
        loc(`契约版本冲突：base_version=${body.base_version}，当前版本=${row.current_version}`, `Contract version conflict: base_version=${body.base_version}, current version=${row.current_version}`),
        loc("先 GET 详情取最新 current_version 再提交", "GET the details for the latest current_version first, then submit"),
      );
    }
    const contract = missionContractSchema.parse(body.contract);
    const ts = this.now();
    const contractJson = JSON.stringify(contract);
    const newVersion = row.current_version + 1;

    this.store.updateMission(id, {
      title: contract.title,
      contract_json: contractJson,
      current_version: newVersion,
      updated_at: ts,
    });

    const revision: MissionRevisionRow = {
      id: this.newId(),
      mission_id: id,
      version: newVersion,
      contract_json: contractJson,
      change_summary: body.change_summary ?? "契约更新",
      approved_by: body.approved_by ?? null,
      effective_at: ts,
      created_at: ts,
    };
    this.store.insertMissionRevision(revision);

    // 预设三件套任一变化 → 追加一条 policy_revisions 并 emit policy.updated。
    const policies = this.store.listPolicyRevisions(id);
    const last = policies.length > 0 ? policies[policies.length - 1]! : null;
    if (last !== null) {
      const lastConfig = parseJson(last.config_json) as Record<string, unknown>;
      const changed =
        lastConfig["decision_authority"] !== contract.decision_authority ||
        lastConfig["behavior_tendency"] !== contract.behavior_tendency ||
        lastConfig["resource_strategy"] !== contract.resource_strategy;
      if (changed) {
        const mergedConfig = {
          ...this.policyConfigOf(contract),
          overrides: (lastConfig["overrides"] as Record<string, unknown> | undefined) ?? {},
        };
        const parsedPolicy = policyConfigSchema.safeParse(mergedConfig);
        if (!parsedPolicy.success) {
          throw new HttpError(
            ERROR_CODES.POLICY_INVALID,
            loc("新契约的授权预设与已有逐动作覆盖项冲突，请先调整或清空覆盖项", "The new contract's authorization preset conflicts with existing per-action overrides; adjust or clear overrides first"),
            loc("到策略设置中清理冲突的 overrides 后重试", "Clear conflicting overrides in policy settings and retry"),
          );
        }
        const newPolicy: PolicyRevisionRow = {
          id: this.newId(),
          mission_id: id,
          version: last.version + 1,
          // B1：换预设不许顺手清掉用户逐动作的覆盖项；但合并后必须通过 schema 校验，防写坏策略。
          config_json: JSON.stringify(parsedPolicy.data),
          created_by: body.approved_by ?? "user",
          effective_at: ts,
          created_at: ts,
        };
        this.store.insertPolicyRevision(newPolicy);
        this.appendEvent(id, "policy.updated", { policy: policyView(newPolicy) });
      }
    }

    // wake schedule 同步（§4.4）：manual_only → 取消；否则确保存在一条 active。
    const mission = this.latestMissionRow(id);
    if (contract.wake_policy.mode === "manual_only") {
      this.cancelWakeSchedules(id, ts);
      this.store.updateMission(id, { next_wake_at: null, updated_at: ts });
    } else {
      this.ensureWakeSchedule(mission, contract, "contract_updated", ts);
    }

    this.appendEvent(id, "mission.contract_updated", {
      mission: missionView(this.latestMissionRow(id)),
      revision: revisionView(revision),
    });
    return this.getDetail(id);
  }

  // ── 生命周期 ────────────────────────────────────────────────────────

  start(id: string, body?: MissionActionBody): MissionDetail {
    const row = this.requireMissionRow(id);
    this.requireState(row, ["draft"], "start");
    const ts = this.now();
    const contract = missionContractSchema.parse(parseJson(row.contract_json));

    this.store.updateMission(id, { status: "ready", updated_at: ts });

    this.store.insertTriggerEvent({
      id: this.newId(),
      mission_id: id,
      kind: "manual",
      source: "mission.start",
      dedupe_key: `start:${id}:v${row.current_version}`,
      payload_json: JSON.stringify({ reason: body?.reason ?? null }),
      status: "pending",
      cycle_id: null,
      received_at: ts,
      processed_at: null,
    });

    const mission = this.latestMissionRow(id);
    if (contract.wake_policy.mode !== "manual_only") {
      this.ensureWakeSchedule(mission, contract, "mission_started", ts);
    }

    this.appendEvent(id, "mission.started", { mission: missionView(this.latestMissionRow(id)) });
    return this.getDetail(id);
  }

  wake(id: string, body?: WakeMissionBody): WakeMissionResponse {
    const row = this.requireMissionRow(id);
    this.requireState(row, WAKEABLE_STATES, "wake");
    const dedupeKey = body?.client_request_id !== undefined
      ? `api:${body.client_request_id}`
      : `api:${this.newId()}`;
    const existing = this.store.findTriggerEventByDedupe(id, dedupeKey);
    if (existing !== undefined) {
      return { mission: missionView(row), trigger: triggerView(existing) };
    }
    const ts = this.now();
    const trigger: TriggerEventRow = {
      id: this.newId(),
      mission_id: id,
      kind: "manual",
      source: "api.wake",
      dedupe_key: dedupeKey,
      payload_json: JSON.stringify({ reason: body?.reason ?? null }),
      status: "pending",
      cycle_id: null,
      received_at: ts,
      processed_at: null,
    };
    this.store.insertTriggerEvent(trigger);
    this.appendEvent(id, "wake.triggered", { trigger: triggerView(trigger), source: "api.wake" });
    return { mission: missionView(row), trigger: triggerView(trigger) };
  }

  async pause(id: string, body?: MissionActionBody): Promise<MissionDetail> {
    const row = this.requireMissionRow(id);
    this.requireState(row, PAUSABLE_STATES, "pause");
    const ts = this.now();
    const reason = body?.reason ?? "paused";
    // 先落暂停状态再取消轮次：若选了「跑完这轮」，保留在跑周期行与租约，只改使命状态挡新派单。
    if (body?.finish_current_turn !== true) {
      this.cancelRunningCycles(id, reason, ts);
    }
    this.store.updateMission(id, { status: "paused", updated_at: ts });
    // B15 暂停语义：默认立刻取消（C6 的 awaited 取消，结果进事件对账），
    // 用户显式选了「跑完这轮」才让在跑轮次收尾；worker 查状态挡新派单。
    let stopped: { cancelled: unknown[]; failed: unknown[] } = { cancelled: [], failed: [] };
    if (body?.finish_current_turn !== true) {
      try {
        stopped = await this.stopLiveTurns(id);
      } catch (error) {
        stopped = { cancelled: [], failed: [{ error: error instanceof Error ? error.message : String(error) }] };
      }
    }
    this.appendEvent(id, "mission.paused", {
      mission: missionView(this.latestMissionRow(id)),
      reason: body?.reason ?? null,
      cancelled_turns: stopped.cancelled,
      cancel_failures: stopped.failed,
    });
    return this.getDetail(id);
  }

  resume(id: string, body?: MissionActionBody): MissionDetail {
    const row = this.requireMissionRow(id);
    this.requireState(row, ["paused"], "resume");
    const ts = this.now();
    this.store.updateMission(id, { status: "ready", updated_at: ts });
    this.appendEvent(id, "mission.resumed", {
      mission: missionView(this.latestMissionRow(id)),
      reason: body?.reason ?? null,
    });
    return this.getDetail(id);
  }

  async stop(id: string, body?: MissionActionBody): Promise<MissionDetail> {
    const row = this.requireMissionRow(id);
    if (row.status === "archived") {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        loc(`使命当前状态 ${row.status} 不允许 stop`, `The mission's current status ${row.status} doesn't allow stop`),
        loc("已归档的使命只读", "An archived mission is read-only"),
      );
    }
    const ts = this.now();
    this.cancelRunningCycles(id, body?.reason ?? "stopped", ts);

    for (const schedule of this.store.listSchedules(id)) {
      if (schedule.status === "active" || schedule.status === "paused") {
        this.store.updateSchedule(schedule.id, { status: "cancelled", updated_at: ts });
      }
    }

    for (const trigger of this.store.listTriggerEvents(id, { status: "pending" })) {
      this.store.updateTriggerEvent(trigger.id, { status: "skipped", processed_at: ts });
      this.appendEvent(id, "wake.skipped", { trigger_id: trigger.id, reason: "mission_stopped" });
    }

    // 停止是终局：不认 finish_current_turn，归档后下面统一真取消。
    this.store.updateMission(id, {
      status: "archived",
      next_wake_at: null,
      archived_at: ts,
      updated_at: ts,
    });
    const stopped = await this.stopLiveTurns(id);
    this.appendEvent(id, "mission.stopped", {
      mission: missionView(this.latestMissionRow(id)),
      cancelled_turns: stopped.cancelled,
      cancel_failures: stopped.failed,
    });
    this.appendEvent(id, "mission.archived", { mission: missionView(this.latestMissionRow(id)) });
    return this.getDetail(id);
  }

  // ── 内部 helper ─────────────────────────────────────────────────────

  /** 取消该使命所有 running 周期并 emit cycle.cancelled。 */
  private cancelRunningCycles(missionId: string, reason: string, ts: string): void {
    for (const cycle of this.store.listMissionCycles(missionId)) {
      if (cycle.status !== "running") continue;
      this.store.updateMissionCycle(cycle.id, {
        status: "cancelled",
        summary: reason,
        lease_owner: null,
        lease_expires_at: null,
        ended_at: ts,
      });
      const latest = this.store.getMissionCycle(cycle.id);
      if (latest === undefined) continue;
      this.appendEvent(missionId, "cycle.cancelled", { cycle: cycleView(latest), reason });
    }
  }

  /** 若不存在 active 的 wake schedule 则插入一条（next_wake_at 留空，等周期完成回填）。 */
  private ensureWakeSchedule(
    mission: MissionRow,
    contract: MissionContract,
    reason: string,
    ts: string,
  ): void {
    const hasActive = this.store
      .listSchedules(mission.id)
      .some((schedule) => schedule.kind === "wake" && schedule.status === "active");
    if (hasActive) return;
    this.store.insertSchedule({
      id: this.newId(),
      mission_id: mission.id,
      kind: "wake",
      status: "active",
      next_wake_at: null,
      timezone: contract.wake_policy.timezone,
      interval_seconds: null,
      reason,
      created_by_agent_id: mission.lead_agent_id,
      dedupe_key: null,
      created_at: ts,
      updated_at: ts,
    });
  }

  /** 把该使命所有 active/paused 的 wake schedule 置 cancelled。 */
  private cancelWakeSchedules(missionId: string, ts: string): void {
    for (const schedule of this.store.listSchedules(missionId)) {
      if (schedule.kind !== "wake") continue;
      if (schedule.status !== "active" && schedule.status !== "paused") continue;
      this.store.updateSchedule(schedule.id, { status: "cancelled", updated_at: ts });
    }
  }

  // ── 供 CT1-BE-02b worker 使用 ───────────────────────────────────────

  /** 开始一个周期：插入 running cycle（带租约），mission → running，emit cycle.started。 */
  beginCycle(
    missionId: string,
    trigger: TriggerEventRow,
    leaseOwner: string,
    leaseMs: number,
  ): { cycle: MissionCycleRow; mission: MissionRow } {
    const currentMission = this.requireMissionRow(missionId);
    if (currentMission.status === "archived" || currentMission.status === "completed" || currentMission.status === "paused") {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        loc(`使命当前状态 ${currentMission.status} 不允许启动新周期`, `Mission status ${currentMission.status} cannot start a new cycle`),
        null,
      );
    }
    const ts = this.now();
    const cycles = this.store.listMissionCycles(missionId);
    const cycleNo = cycles.reduce((max, cycle) => Math.max(max, cycle.cycle_no), 0) + 1;
    const row: MissionCycleRow = {
      id: this.newId(),
      mission_id: missionId,
      cycle_no: cycleNo,
      trigger_kind: trigger.kind,
      trigger_event_id: trigger.id,
      status: "running",
      summary: null,
      checkpoint_json: null,
      lease_owner: leaseOwner,
      lease_expires_at: new Date(Date.parse(ts) + leaseMs).toISOString(),
      started_at: ts,
      ended_at: null,
      created_at: ts,
    };
    this.store.insertMissionCycle(row);
    this.store.updateMission(missionId, { status: "running", updated_at: ts });
    this.appendEvent(missionId, "cycle.started", { cycle: cycleView(row) });
    return { cycle: row, mission: this.latestMissionRow(missionId) };
  }

  /** 写周期检查点并 emit cycle.checkpointed。 */
  checkpointCycle(cycleId: string, state: Record<string, unknown>): void {
    const cycle = this.store.getMissionCycle(cycleId);
    if (cycle === undefined) {
      throw new Error(`周期不存在: ${cycleId}`);
    }
    const ts = this.now();
    this.store.insertMissionCheckpoint({
      id: this.newId(),
      mission_id: cycle.mission_id,
      cycle_id: cycleId,
      state_json: JSON.stringify(state),
      created_at: ts,
    });
    this.store.updateMissionCycle(cycleId, {
      checkpoint_json: JSON.stringify({ ...state, saved_at: ts }),
    });
    const latest = this.store.getMissionCycle(cycleId);
    if (latest === undefined) {
      throw new Error(`周期不存在: ${cycleId}`);
    }
    this.appendEvent(cycle.mission_id, "cycle.checkpointed", {
      cycle: cycleView(latest),
      checkpoint: state,
    }, { cycleId });
  }

  /** 完成周期：cycle → completed，mission → sleeping，emit cycle.completed（+ wake.scheduled）。 */
  completeCycle(
    cycleId: string,
    input: { summary: string; nextWakeAt: string | null; missionStatus?: MissionStatus },
  ): { cycle: MissionCycleRow; mission: MissionRow } {
    const cycle = this.store.getMissionCycle(cycleId);
    if (cycle === undefined) {
      throw new Error(`周期不存在: ${cycleId}`);
    }
    const ts = this.now();
    this.store.updateMissionCycle(cycleId, {
      status: "completed",
      summary: input.summary,
      lease_owner: null,
      lease_expires_at: null,
      ended_at: ts,
    });
    const mission = this.store.getMission(cycle.mission_id);
    if (mission !== undefined && mission.status !== "archived" && mission.status !== "completed" && mission.status !== "paused") {
      this.store.updateMission(cycle.mission_id, {
        // B12：等决策时真进 waiting_approval，不再一律 sleeping 装没事。
        status: input.missionStatus ?? "sleeping",
        next_wake_at: input.nextWakeAt,
        updated_at: ts,
      });
    }
    const latestCycle = this.store.getMissionCycle(cycleId);
    if (latestCycle === undefined) {
      throw new Error(`周期不存在: ${cycleId}`);
    }
    this.appendEvent(cycle.mission_id, "cycle.completed", {
      cycle: cycleView(latestCycle),
      summary: input.summary,
    }, { cycleId });
    if (input.nextWakeAt !== null) {
      this.appendEvent(cycle.mission_id, "wake.scheduled", {
        mission_id: cycle.mission_id,
        next_wake_at: input.nextWakeAt,
        reason: "cycle_completed",
      }, { cycleId });
    }
    return { cycle: latestCycle, mission: this.latestMissionRow(cycle.mission_id) };
  }

  /** 中断周期（worker recover 用）：cycle → interrupted/failed，清租约，emit cycle.failed。 */
  interruptCycle(
    cycleId: string,
    input: {
      reason: string;
      toStatus?: "interrupted" | "failed";
      missionStatus?: MissionStatus;
      summary?: string;
    },
  ): { cycle: MissionCycleRow; mission: MissionRow } {
    const cycle = this.store.getMissionCycle(cycleId);
    if (cycle === undefined) {
      throw new Error(`周期不存在: ${cycleId}`);
    }
    const ts = this.now();
    this.store.updateMissionCycle(cycleId, {
      status: input.toStatus ?? "interrupted",
      summary: input.summary ?? input.reason,
      lease_owner: null,
      lease_expires_at: null,
      ended_at: ts,
    });
    if (input.missionStatus !== undefined) {
      const mission = this.store.getMission(cycle.mission_id);
      if (mission !== undefined && mission.status !== "archived" && mission.status !== "completed" && mission.status !== "paused") {
        this.store.updateMission(cycle.mission_id, { status: input.missionStatus, updated_at: ts });
      }
    }
    const latestCycle = this.store.getMissionCycle(cycleId);
    if (latestCycle === undefined) {
      throw new Error(`周期不存在: ${cycleId}`);
    }
    this.appendEvent(cycle.mission_id, "cycle.failed", {
      cycle: cycleView(latestCycle),
      reason: input.reason,
    }, { cycleId });
    return { cycle: latestCycle, mission: this.latestMissionRow(cycle.mission_id) };
  }

  // ── 供 CT4-BE-06 worker / 真实执行器使用 ────────────────────────────

  /**
   * 同步 wake schedule（§4.4）：每个使命最多一条 active 的 wake schedule。
   * manual_only 取消所有 active/paused wake；否则保留一条 active 并更新
   * next_wake_at/interval_seconds/timezone/updated_at，没有则插入
   *（reason `cycle_completed`、created_by_agent_id = mission.lead_agent_id）。
   */
  syncWakeSchedule(
    mission: MissionRow,
    manualOnly: boolean,
    next: string | null,
    intervalSeconds: number | null,
    timezone: string,
  ): void {
    const ts = this.now();
    const wakeSchedules = this.store
      .listSchedules(mission.id)
      .filter(
        (schedule) =>
          schedule.kind === "wake" &&
          (schedule.status === "active" || schedule.status === "paused"),
      );

    if (manualOnly) {
      for (const schedule of wakeSchedules) {
        this.store.updateSchedule(schedule.id, { status: "cancelled", updated_at: ts });
      }
      return;
    }

    const actives = wakeSchedules.filter((schedule) => schedule.status === "active");
    const keep: ScheduleRow | null = actives.length > 0 ? actives[actives.length - 1]! : null;

    for (const schedule of wakeSchedules) {
      if (keep !== null && schedule.id === keep.id) continue;
      this.store.updateSchedule(schedule.id, { status: "cancelled", updated_at: ts });
    }

    if (keep === null) {
      this.store.insertSchedule({
        id: this.newId(),
        mission_id: mission.id,
        kind: "wake",
        status: "active",
        next_wake_at: next,
        timezone,
        interval_seconds: intervalSeconds,
        reason: "cycle_completed",
        created_by_agent_id: mission.lead_agent_id,
        dedupe_key: null,
        created_at: ts,
        updated_at: ts,
      });
      return;
    }

    this.store.updateSchedule(keep.id, {
      status: "active",
      next_wake_at: next,
      interval_seconds: intervalSeconds,
      timezone,
      updated_at: ts,
    });
  }

  /**
   * 失败周期：cycle → failed（清租约、summary 缺省取 reason），
   * 可选更新使命状态/next_wake_at（跳过 archived/completed），emit cycle.failed；
   * nextWakeAt 非 null 时追加 wake.scheduled（reason `cycle_failed`）。
   */
  failCycle(
    cycleId: string,
    input: {
      reason: string;
      summary?: string;
      missionStatus?: MissionStatus;
      nextWakeAt?: string | null;
    },
  ): { cycle: MissionCycleRow; mission: MissionRow } {
    const cycle = this.store.getMissionCycle(cycleId);
    if (cycle === undefined) {
      throw new Error(`周期不存在: ${cycleId}`);
    }
    const ts = this.now();
    this.store.updateMissionCycle(cycleId, {
      status: "failed",
      summary: input.summary ?? input.reason,
      lease_owner: null,
      lease_expires_at: null,
      ended_at: ts,
    });
    const mission = this.store.getMission(cycle.mission_id);
    if (
      mission !== undefined &&
      mission.status !== "archived" &&
      mission.status !== "completed" &&
      (input.missionStatus !== undefined || input.nextWakeAt !== undefined)
    ) {
      this.store.updateMission(mission.id, {
        ...(input.missionStatus !== undefined ? { status: input.missionStatus } : {}),
        ...(input.nextWakeAt !== undefined ? { next_wake_at: input.nextWakeAt } : {}),
        updated_at: ts,
      });
    }
    const latestCycle = this.store.getMissionCycle(cycleId);
    if (latestCycle === undefined) {
      throw new Error(`周期不存在: ${cycleId}`);
    }
    this.appendEvent(
      cycle.mission_id,
      "cycle.failed",
      { cycle: cycleView(latestCycle), reason: input.reason },
      { cycleId },
    );
    if (input.nextWakeAt !== undefined && input.nextWakeAt !== null) {
      this.appendEvent(
        cycle.mission_id,
        "wake.scheduled",
        {
          mission_id: cycle.mission_id,
          next_wake_at: input.nextWakeAt,
          reason: "cycle_failed",
        },
        { cycleId },
      );
    }
    return { cycle: latestCycle, mission: this.latestMissionRow(cycle.mission_id) };
  }

  /**
   * 完成使命：非 archived → completed、next_wake_at=null，取消全部 active/paused
   * schedule（含 wake/review/monitor），emit mission.completed。
   */
  completeMission(missionId: string, input?: { reason?: string }): MissionRow {
    const mission = this.requireMissionRow(missionId);
    if (mission.status === "archived") {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        loc(`使命当前状态 ${mission.status} 不允许完成`, `The mission's current status ${mission.status} doesn't allow completing`),
        loc("已归档的使命只读", "An archived mission is read-only"),
      );
    }
    const ts = this.now();
    this.store.updateMission(missionId, {
      status: "completed",
      next_wake_at: null,
      updated_at: ts,
    });
    for (const schedule of this.store.listSchedules(missionId)) {
      if (schedule.status === "active" || schedule.status === "paused") {
        this.store.updateSchedule(schedule.id, { status: "cancelled", updated_at: ts });
      }
    }
    this.appendEvent(missionId, "mission.completed", {
      mission: missionView(this.latestMissionRow(missionId)),
      reason: input?.reason ?? null,
    });
    return this.latestMissionRow(missionId);
  }
}
