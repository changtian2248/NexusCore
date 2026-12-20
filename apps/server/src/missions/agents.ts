// CT4-BE-03：Agent 身份 / 绑定服务（docs/CT4_SPEC.md §4.1、§2.2、§2.3）。
// agent_id 与 harness/model 解耦：换绑只新建会话 + 新 binding，保留 agent 身份与既有记忆授权。
import { randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  agentBindingSchema,
  agentSchema,
  type Agent,
  type AgentBinding,
  type ChangeAgentBindingBody,
  type CreateTeamBody,
  type SessionView,
  type Team,
  type TeamMember,
  type TeamMemberSpec,
} from "@nexuscore/contracts";
import type { AgentBindingRow, AgentRow, MissionRow, Store } from "../db.js";
import { HttpError, executorNotConfiguredError } from "../errors.js";
import type { MemoryProvisioner } from "../memory/provisioning.js";
import type { MemoryService } from "../memory/service.js";
import type { CreateSessionInput, SessionRuntime } from "../runtime.js";
import type { TeamService } from "../teams/service.js";
import { loc } from "@nexuscore/contracts";

/**
 * 主 Agent 绑定配置。A1 后没有默认值：`harness` 为 null/缺失就是没配置，
 * 使命周期会明确报「未配置执行器」，不静默退回 mock 跑模拟规划。
 * 用户显式指定 "mock" 仍然可以，那是演练，界面和用量都会标模拟。
 */
export interface LeadBindingConfig {
  harness?: string | null;
  model?: string | null;
  effort?: string | null;
  permission_mode?: string | null;
  workspace_path?: string | null;
}

export interface AgentServiceOptions {
  store: Store;
  runtime: SessionRuntime;
  memory: MemoryService;
  provisioner: MemoryProvisioner;
  /** ensureMissionTeam 用；为 null 时调用 ensureMissionTeam 抛 Error（也可稍后 setTeams 注入）。 */
  teams?: TeamService | null;
  now?: () => string;
  newId?: () => string;
  defaultLead?: LeadBindingConfig;
}

/** 团队名称上限（createTeamBodySchema：1..80）；超长使命标题安全截断。 */
function clampTeamName(name: string): string {
  return name.length > 80 ? name.slice(0, 80) : name;
}

export class AgentService {
  private readonly store: Store;
  private readonly runtime: SessionRuntime;
  private readonly memory: MemoryService;
  private readonly provisioner: MemoryProvisioner;
  private teams: TeamService | null;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly defaultLead: LeadBindingConfig | undefined;

  constructor(options: AgentServiceOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.memory = options.memory;
    this.provisioner = options.provisioner;
    this.teams = options.teams ?? null;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
    this.defaultLead = options.defaultLead;
  }

  /** 延迟注入 TeamService（app.ts 构造顺序需要时使用）。 */
  setTeams(teams: TeamService | null): void {
    this.teams = teams;
  }

  private agentView(row: AgentRow): Agent {
    return agentSchema.parse({
      id: row.id,
      mission_id: row.mission_id ?? null,
      role: row.role,
      name: row.name,
      status: row.status,
      behavior_tendency: row.behavior_tendency ?? null,
      memory_scope: row.memory_scope,
      current_binding_id: row.current_binding_id ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
  }

  private bindingView(row: AgentBindingRow): AgentBinding {
    return agentBindingSchema.parse({
      id: row.id,
      agent_id: row.agent_id,
      mission_id: row.mission_id ?? null,
      harness_id: row.harness_id,
      model: row.model ?? null,
      effort: row.effort ?? null,
      permission_mode: row.permission_mode ?? null,
      harness_slot: row.harness_slot ?? null,
      harness_profile: row.harness_profile ?? null,
      session_id: row.session_id ?? null,
      status: row.status,
      created_at: row.created_at,
      retired_at: row.retired_at ?? null,
    });
  }

  /** 读取 Agent 行；不存在 → 404 NXC-AGENT-NOT-FOUND。 */
  requireAgent(agentId: string): AgentRow {
    const row = this.store.getAgent(agentId);
    if (row === undefined) {
      throw new HttpError(ERROR_CODES.AGENT_NOT_FOUND, loc(`Agent 不存在: ${agentId}`, `Agent doesn't exist: ${agentId}`), null);
    }
    return row;
  }

  /**
   * 当前 active 绑定：优先 current_binding_id 指向的行（需为 active）；
   * 否则取该 agent 所有 active 绑定中最新一条（created_at DESC, id DESC）。
   */
  getActiveBinding(agentId: string): AgentBindingRow | null {
    const agent = this.store.getAgent(agentId);
    const currentId = agent?.current_binding_id ?? null;
    if (currentId !== null && currentId !== "") {
      const current = this.store.getAgentBinding(currentId);
      if (current !== undefined && current.agent_id === agentId && current.status === "active") {
        return current;
      }
    }
    const actives = this.store
      .listAgentBindings(agentId)
      .filter((row) => row.status === "active")
      .sort((a, b) =>
        a.created_at === b.created_at
          ? b.id.localeCompare(a.id)
          : b.created_at.localeCompare(a.created_at),
      );
    return actives[0] ?? null;
  }

  /** Agent 详情视图（agent + 当前 active binding 或 null）。 */
  getAgentDetail(agentId: string): { agent: Agent; binding: AgentBinding | null } {
    const agent = this.requireAgent(agentId);
    const binding = this.getActiveBinding(agentId);
    return {
      agent: this.agentView(agent),
      binding: binding === null ? null : this.bindingView(binding),
    };
  }

  /**
   * 确保使命主 Agent 有可用绑定与会话。
   * 已有 active 绑定且其会话属于该使命 → 直接复用；否则按 defaultLead 新建内部会话 + retire 旧绑定 + 新 binding。
   */
  async ensureLeadBinding(
    mission: MissionRow,
  ): Promise<{ agent: AgentRow; binding: AgentBindingRow; session: SessionView }> {
    const leadAgentId = mission.lead_agent_id;
    if (leadAgentId === null || leadAgentId === "") {
      throw new HttpError(ERROR_CODES.MISSION_INVALID_STATE, loc("使命缺少主 Agent", "The mission has no lead agent"), null);
    }
    const agent = this.requireAgent(leadAgentId);

    // 1. 复用：active 绑定 + 会话存在 + 会话归属本使命。
    const existing = this.getActiveBinding(leadAgentId);
    if (existing !== null && existing.session_id !== null && existing.session_id !== "") {
      const sessionRow = this.store.getSession(existing.session_id);
      if (sessionRow !== undefined && sessionRow.mission_id === mission.id) {
        const session = this.runtime.getSession(existing.session_id);
        if (agent.current_binding_id !== existing.id) {
          this.store.updateAgent(leadAgentId, {
            current_binding_id: existing.id,
            updated_at: this.now(),
          });
        }
        this.provisioner.ensureMissionScopes(mission, {
          leadAgentId,
          leadAgentName: agent.name,
          leadSessionId: session.id,
          teamId: mission.team_id ?? null,
        });
        const latestAgent = this.store.getAgent(leadAgentId) ?? agent;
        const latestBinding = this.store.getAgentBinding(existing.id) ?? existing;
        return { agent: latestAgent, binding: latestBinding, session };
      }
    }

    // 2. 新建：先建会话（失败直接抛，不改任何既有状态）。
    const cfg = this.defaultLead ?? {};
    if (cfg.harness === undefined || cfg.harness === null || cfg.harness === "") {
      throw executorNotConfiguredError(loc("使命主控", "The mission lead"));
    }
    const input: CreateSessionInput = {
      harness: cfg.harness,
      title: `使命主控 · ${mission.title}`,
      ...(cfg.model !== undefined ? { model: cfg.model } : {}),
      ...(cfg.effort !== undefined ? { effort: cfg.effort } : {}),
      ...(cfg.permission_mode !== undefined ? { permission_mode: cfg.permission_mode } : {}),
      ...(cfg.workspace_path !== undefined && cfg.workspace_path !== null
        ? { workspace_path: cfg.workspace_path }
        : {}),
    };
    const session = await this.runtime.createSession(input, { missionId: mission.id });
    const ts = this.now();

    // 旧 active bindings → retired。
    for (const row of this.store.listAgentBindings(leadAgentId)) {
      if (row.status === "active") {
        this.store.updateAgentBinding(row.id, { status: "retired", retired_at: ts });
      }
    }

    const bindingId = this.newId();
    const row: AgentBindingRow = {
      id: bindingId,
      agent_id: leadAgentId,
      mission_id: mission.id,
      harness_id: cfg.harness,
      model: cfg.model ?? null,
      effort: cfg.effort ?? null,
      permission_mode: cfg.permission_mode ?? null,
      harness_slot: null,
      harness_profile: null,
      session_id: session.id,
      status: "active",
      created_at: ts,
      retired_at: null,
    };
    this.store.insertAgentBinding(row);
    this.store.updateAgent(leadAgentId, { current_binding_id: bindingId, updated_at: ts });

    this.provisioner.ensureMissionScopes(mission, {
      leadAgentId,
      leadAgentName: agent.name,
      leadSessionId: session.id,
      teamId: mission.team_id ?? null,
    });

    const latestAgent = this.store.getAgent(leadAgentId) ?? agent;
    const latestBinding = this.store.getAgentBinding(bindingId) ?? row;
    return { agent: latestAgent, binding: latestBinding, session };
  }

  /**
   * 换绑：新建会话 + 新 active binding，旧 active 绑定 retired；旧会话保留不删不改。
   * 新会话会被授予 mission scope（及该 agent 自身 scope）的读/写授权。
   */
  async changeBinding(
    agentId: string,
    body: ChangeAgentBindingBody,
  ): Promise<{ agent: Agent; binding: AgentBinding; session: SessionView }> {
    const agent = this.requireAgent(agentId);
    if (agent.mission_id === null || agent.mission_id === "") {
      throw new HttpError(ERROR_CODES.MISSION_INVALID_STATE, loc("Agent 未关联使命，不能换绑", "The agent isn't linked to a mission, so it can't be rebound"), null);
    }
    const missionId = agent.mission_id;
    const mission = this.store.getMission(missionId);
    if (
      mission === undefined ||
      mission.status === "archived" ||
      mission.status === "completed"
    ) {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        loc(`使命当前状态 ${mission?.status ?? "missing"} 不允许换绑`, `The mission's current status ${mission?.status ?? "missing"} doesn't allow rebinding`),
        loc("已归档或已完成的使命只读", "Archived or completed missions are read-only"),
      );
    }
    if (agent.status !== "active") {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        loc(`Agent 当前状态 ${agent.status} 不允许换绑`, `The agent's current status ${agent.status} doesn't allow rebinding`),
        null,
      );
    }
    if (agent.role === "temp_reviewer") {
      throw new HttpError(ERROR_CODES.MISSION_INVALID_STATE, loc("临时审查员不允许换绑", "Temporary reviewers can't be rebound"), null);
    }

    // 先建新会话：未知 harness / not ready 直接向上抛，此时旧 binding 与 agent 均未改动。
    const title =
      agent.role === "lead" ? `使命主控 · ${mission.title}` : `使命成员 · ${agent.name}`;
    const input: CreateSessionInput = {
      harness: body.harness_id,
      title,
      ...(body.model !== undefined ? { model: body.model } : {}),
      ...(body.effort !== undefined ? { effort: body.effort } : {}),
      ...(body.permission_mode !== undefined ? { permission_mode: body.permission_mode } : {}),
      ...(body.workspace_path !== undefined && body.workspace_path !== null
        ? { workspace_path: body.workspace_path }
        : {}),
    };
    const session = await this.runtime.createSession(input, { missionId: mission.id });
    const ts = this.now();

    // 旧 active bindings → retired（旧会话保留）。
    for (const row of this.store.listAgentBindings(agentId)) {
      if (row.status === "active") {
        this.store.updateAgentBinding(row.id, { status: "retired", retired_at: ts });
      }
    }

    const bindingId = this.newId();
    const row: AgentBindingRow = {
      id: bindingId,
      agent_id: agentId,
      mission_id: mission.id,
      harness_id: body.harness_id,
      model: body.model ?? null,
      effort: body.effort ?? null,
      permission_mode: body.permission_mode ?? null,
      harness_slot: body.harness_slot ?? null,
      harness_profile: body.harness_profile ?? null,
      session_id: session.id,
      status: "active",
      created_at: ts,
      retired_at: null,
    };
    this.store.insertAgentBinding(row);
    this.store.updateAgent(agentId, { current_binding_id: bindingId, updated_at: ts });

    // 作用域供给：lead 换绑 → 新会话授权给 mission scope 与 lead agent scope；
    // 非 lead → 新会话额外授权给自身 agent scope 与 mission scope。
    const leadAgentId = mission.lead_agent_id ?? agentId;
    const leadAgentRow = this.store.getAgent(leadAgentId);
    this.provisioner.ensureMissionScopes(mission, {
      leadAgentId,
      leadAgentName: leadAgentRow?.name ?? null,
      leadSessionId: agent.role === "lead" ? session.id : null,
      teamId: mission.team_id ?? null,
    });
    if (agent.role !== "lead") {
      const scopeId = this.provisioner.ensureAgentScope({ id: agentId, name: agent.name });
      this.provisioner.grantSessionToScope(scopeId, session.id);
      this.provisioner.grantSessionToMissionScope(mission.id, session.id);
    }

    const latestAgent = this.store.getAgent(agentId) ?? agent;
    const latestBinding = this.store.getAgentBinding(bindingId) ?? row;
    return {
      agent: this.agentView(latestAgent),
      binding: this.bindingView(latestBinding),
      session,
    };
  }

  private pickLeadMemberId(team: Team, members: TeamMember[]): string | null {
    const member =
      members.find((m) => m.id === team.lead_member_id) ??
      members.find((m) => m.role === "lead") ??
      members[0];
    return member?.id ?? null;
  }

  /**
   * 确保使命团队存在：已有 team_id 且团队存在 → 复用并找 lead member；
   * 否则按 lead 绑定创建「使命团队 · <title>」并回写 mission.team_id。
   */
  async ensureMissionTeam(
    mission: MissionRow,
    lead: { agent: AgentRow; binding: AgentBindingRow; session: SessionView },
  ): Promise<{ team: Team; leadMemberId: string }> {
    const teams = this.teams;
    if (teams === null) {
      throw new Error("TeamService 未接线（agents.teams 缺失）");
    }

    if (mission.team_id !== null && mission.team_id !== "") {
      const existingRow = this.store.getTeam(mission.team_id);
      if (existingRow !== undefined) {
        const detail = teams.getTeamDetail(mission.team_id);
        const leadMemberId = this.pickLeadMemberId(detail.team, detail.members);
        if (leadMemberId === null) {
          throw new Error(`使命团队缺少成员: ${mission.team_id}`);
        }
        return { team: detail.team, leadMemberId };
      }
    }

    const binding = lead.binding;
    const spec: TeamMemberSpec = {
      name: "主 Agent",
      harness_id: binding.harness_id,
      ...(binding.harness_slot !== null && binding.harness_slot !== ""
        ? { harness_slot: binding.harness_slot }
        : {}),
      ...(binding.harness_profile !== null && binding.harness_profile !== ""
        ? { harness_profile: binding.harness_profile }
        : {}),
      ...(binding.model !== null && binding.model !== "" ? { model: binding.model } : {}),
      ...(binding.effort !== null && binding.effort !== "" ? { effort: binding.effort } : {}),
      ...(binding.permission_mode !== null && binding.permission_mode !== ""
        ? { permission_mode: binding.permission_mode }
        : {}),
    };
    const parentSessionId = binding.session_id ?? lead.session.id;
    const body: CreateTeamBody = {
      name: clampTeamName(`使命团队 · ${mission.title}`),
      parent_session_id: parentSessionId,
      lead: spec,
    };

    try {
      const created = await teams.createTeam(body);
      this.store.updateMission(mission.id, {
        team_id: created.team.id,
        updated_at: this.now(),
      });
      const leadMemberId =
        this.pickLeadMemberId(created.team, created.members) ??
        created.members[0]?.id ??
        null;
      if (leadMemberId === null) {
        throw new Error(`使命团队缺少成员: ${created.team.id}`);
      }
      return { team: created.team, leadMemberId };
    } catch (error) {
      // 同父会话已有活动团队：尽量采用该团队并回写 mission.team_id，否则重抛。
      if (error instanceof HttpError && error.code === ERROR_CODES.TEAM_ALREADY_ACTIVE) {
        const fallbackRow = this.store.activeTeamsForParent(parentSessionId)[0];
        if (fallbackRow !== undefined) {
          this.store.updateMission(mission.id, {
            team_id: fallbackRow.id,
            updated_at: this.now(),
          });
          const detail = teams.getTeamDetail(fallbackRow.id);
          const leadMemberId = this.pickLeadMemberId(detail.team, detail.members);
          if (leadMemberId !== null) {
            return { team: detail.team, leadMemberId };
          }
        }
      }
      throw error;
    }
  }
}
