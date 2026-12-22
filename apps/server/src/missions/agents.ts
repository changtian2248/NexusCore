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
import type { TeamInstancePort, TeamService } from "../teams/service.js";
import type { MissionLeadSpec } from "@nexuscore/contracts";
import { assertNotSilentMock, createSessionFromSpec } from "./session-spec.js";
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
  /** B11：按实例建 lead/成员会话（凭据从库里取）。 */
  instances?: TeamInstancePort;
}

/** lead_config_json 的形状：创建时的选择 + 解析出的会话。 */
export interface StoredLeadConfig extends MissionLeadSpec {
  session_id?: string;
  instance_id?: string | undefined;
}

export function leadConfigOf(mission: MissionRow): StoredLeadConfig | null {
  if (!mission.lead_config_json) return null;
  try {
    return JSON.parse(mission.lead_config_json) as StoredLeadConfig;
  } catch {
    return null;
  }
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
  private readonly instances: TeamInstancePort | null;

  constructor(options: AgentServiceOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.memory = options.memory;
    this.provisioner = options.provisioner;
    this.teams = options.teams ?? null;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
    this.defaultLead = options.defaultLead;
    this.instances = options.instances ?? null;
  }

  get instancePort(): TeamInstancePort | null {
    return this.instances;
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
   * B11 接缝5：按用户创建时的选择绑定 lead。
   *
   * - parent_session：用户正在聊的会话本人就是 lead。同一 session_id、
   *   同一条原生上下文，kind 保持 user_chat，只多一个使命引用和 lead
   *   角色（binding + 之后的团队 lead 行）。代价正面处理：周期在跑时
   *   用户发的话进反馈队列（POST /missions/:id/feedback），下一周期
   *   真读到，不丢也不插队打断正在跑的轮次；直接聊天在会话忙时仍是
   *   SESSION_BUSY 明说，不假装排上了。
   * - lead_chat：新开普通会话当 lead，用户随时能跟它说话。
   * - derived：用户显式选的独立 lead。mission_member，带结构化交接
   *   起步，界面明说它没看过父会话的讨论。
   */
  async bindLeadSpec(
    mission: MissionRow,
    spec: MissionLeadSpec,
  ): Promise<{ agent: AgentRow; binding: AgentBindingRow; session: SessionView }> {
    const leadAgentId = mission.lead_agent_id;
    if (leadAgentId === null || leadAgentId === "") {
      throw new HttpError(ERROR_CODES.MISSION_INVALID_STATE, loc("使命缺少主 Agent", "The mission has no lead agent"), null);
    }
    const agent = this.requireAgent(leadAgentId);
    let session: SessionView;
    let instanceId: string | null = spec.instance_id ?? null;
    if (spec.mode === "parent_session") {
      if (spec.session_id === undefined) {
        throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc("parent_session 必须给 session_id", "parent_session needs a session_id"), null);
      }
      const row = this.store.getSession(spec.session_id);
      if (row === undefined) {
        throw new HttpError(ERROR_CODES.SESSION_NOT_FOUND, loc(`会话不存在: ${spec.session_id}`, `Session doesn't exist: ${spec.session_id}`), null);
      }
      if ((row.kind ?? "user_chat") !== "user_chat") {
        throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc("只有普通会话能当使命 lead 本人", "Only an ordinary session can be the mission lead itself"),
          loc("成员/内部会话已经有别的归属；选 lead_chat 新开，或者显式 derived", "Member and internal sessions already belong somewhere else; pick lead_chat for a new one, or derived explicitly"));
      }
      if (row.mission_id !== null && row.mission_id !== undefined && row.mission_id !== mission.id) {
        throw new HttpError(ERROR_CODES.MISSION_INVALID_STATE,
          loc("这个会话已经是别的使命的 lead", "That session already leads another mission"),
          loc("一个会话一次只带一个使命；先结束那个使命，或者新开 lead 会话", "One session leads one mission at a time; finish that mission first, or open a new lead session"));
      }
      if (row.harness === "mock" && spec.rehearsal !== true) {
        assertNotSilentMock(this.instances, { harness_id: "mock", rehearsal: spec.rehearsal }, "使命 lead", "The mission lead");
      }
      const active = this.store.activeTeamsForParent(row.id);
      if (active.length > 0 && (mission.team_id === null || active[0]!.id !== mission.team_id)) {
        throw new HttpError(ERROR_CODES.TEAM_ALREADY_ACTIVE,
          loc("这个会话已经有一个活动团队", "That session already has an active team"),
          loc("先收尾或归档现有团队再让它带使命——NexusCore 不会把普通团队偷偷改成使命团队", "Wrap up or archive the existing team before it leads a mission — NexusCore won't quietly turn an ordinary team into a mission team"));
      }
      this.store.updateSession(row.id, {
        mission_id: mission.id,
        kind: "user_chat",
        ...(spec.workspace_path ? { workspace_path: spec.workspace_path } : {}),
        updated_at: this.now(),
      });
      session = this.runtime.getSession(row.id);
      instanceId = this.instances?.instanceForSession(row.id) ?? instanceId;
    } else {
      assertNotSilentMock(this.instances, spec, "使命 lead", "The mission lead");
      const created = await createSessionFromSpec(
        this.runtime,
        this.instances,
        spec,
        spec.mode === "lead_chat" ? `使命 · ${mission.title}` : `使命主控 · ${mission.title}`,
        { missionId: mission.id, kind: spec.mode === "lead_chat" ? "user_chat" : "mission_member" },
      );
      session = created.session;
      instanceId = created.instanceId;
      if (spec.mode === "derived") {
        // 独立 lead 没看过父会话讨论：首轮交接把契约和用户说明递给它，
        // 并明说这不是完整恢复。pending_handoff 由 runtime 在首轮注入。
        const note = spec.handoff_note?.trim();
        this.store.updateSession(session.id, {
          pending_handoff: [
            "你是这个使命的独立 lead（用户显式派生的）。你没看过用户和父会话的讨论，下面是全部交接，别假装记得更多。",
            `使命契约：${mission.contract_json}`,
            note ? `用户给的交接说明：${note}` : "用户没给额外交接说明。",
          ].join("\n\n"),
        });
      }
    }
    const ts = this.now();
    for (const row of this.store.listAgentBindings(leadAgentId)) {
      if (row.status === "active") this.store.updateAgentBinding(row.id, { status: "retired", retired_at: ts });
    }
    const bindingId = this.newId();
    const binding: AgentBindingRow = {
      id: bindingId,
      agent_id: leadAgentId,
      mission_id: mission.id,
      harness_id: session.harness,
      model: session.model,
      effort: session.effort,
      permission_mode: session.permission_mode,
      harness_slot: session.harness_slot,
      harness_profile: session.harness_profile,
      session_id: session.id,
      status: "active",
      created_at: ts,
      retired_at: null,
    };
    this.store.insertAgentBinding(binding);
    this.store.updateAgent(leadAgentId, { current_binding_id: bindingId, updated_at: ts });
    const config: StoredLeadConfig = {
      ...spec,
      session_id: session.id,
      ...(instanceId !== null ? { instance_id: instanceId } : {}),
      harness_id: session.harness,
      workspace_path: spec.workspace_path ?? session.workspace_path ?? null,
    };
    this.store.updateMission(mission.id, {
      lead_mode: spec.mode,
      lead_config_json: JSON.stringify(config),
      workspace_path: config.workspace_path ?? mission.workspace_path ?? null,
      updated_at: ts,
    });
    this.provisioner.ensureMissionScopes(this.store.getMission(mission.id) ?? mission, {
      leadAgentId,
      leadAgentName: agent.name,
      leadSessionId: session.id,
      teamId: mission.team_id ?? null,
    });
    return {
      agent: this.store.getAgent(leadAgentId) ?? agent,
      binding,
      session: this.runtime.getSession(session.id),
    };
  }

  /**
   * B11：换绑/派生的结构化交接。任务摘要、成果引用、记忆索引由服务端
   * 从库里拼（不信模型自报），新会话首轮由 runtime 注入 pending_handoff。
   */
  buildHandoff(mission: MissionRow, agentName: string, reason: string): string {
    const lines = [
      `你是「${agentName}」，刚换了绑定（${reason}）。身份和记忆授权没变，原生上下文没带过来——下面是服务端从账本拼的交接，别假装记得更多。`,
      `使命契约：${mission.contract_json}`,
    ];
    if (mission.team_id) {
      const members = this.store.listTeamMembers(mission.team_id);
      const tasks = this.store.listTeamTasks(mission.team_id).slice(-30);
      lines.push("## 团队", ...members.map((m) => `- ${m.name}（${m.role}，${m.harness_id}，${m.status}）`));
      lines.push("## 任务与成果引用", ...(tasks.length === 0 ? ["（还没有任务）"] : tasks.map((t) =>
        `- [${t.status}] ${t.title}${t.result_summary ? ` —— ${t.result_summary.slice(0, 300)}` : ""}${t.handoff_id ? `（交接 ${t.handoff_id}）` : ""}`)));
    }
    const cycles = this.store.listMissionCycles(mission.id).slice(-5);
    if (cycles.length > 0) {
      lines.push("## 最近周期", ...cycles.map((c) => `- #${c.cycle_no} ${c.status}：${c.summary ?? "（无摘要）"}`));
    }
    try {
      const index = this.memory.index({ kind: "owner" }, `scope_mission_${mission.id}`, { maxTokens: 800 }).content;
      if (index.trim() !== "") lines.push("## 使命记忆索引（正文用 nexus_memory.search/read 按需读）", index);
    } catch {
      // 作用域还没建就没索引，交接其余部分照常。
    }
    return lines.join("\n");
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

    // 2. 创建时选了 lead 但还没绑（比如草稿后补绑）：按选择绑。
    const stored = leadConfigOf(mission);
    if (stored !== null && mission.lead_mode !== null && mission.lead_mode !== undefined) {
      return this.bindLeadSpec(mission, stored);
    }
    // 3. 存量使命/测试注入：环境变量改默认的做法已退役（B11），
    // 这里只剩 app options 的显式注入。没注入就明确报没选 lead。
    const cfg = this.defaultLead ?? {};
    if (cfg.harness === undefined || cfg.harness === null || cfg.harness === "") {
      throw executorNotConfiguredError(loc("使命 lead（创建使命时选一家真实执行器或实例，mock 只能显式演练）", "The mission lead (pick a real executor or instance when creating the mission; mock is explicit rehearsal only)"));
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
    // B11：lead 本人（parent_session/lead_chat）换绑后新会话仍是用户
    // 能直接说话的 user_chat，lead_mode 落到 lead_chat；derived 和
    // 成员还是 mission_member。工作区默认继承使命的，不再默认 null。
    const oldBinding = this.getActiveBinding(agentId);
    const oldSessionId = oldBinding?.session_id ?? null;
    const leadChat = agent.role === "lead" && (mission.lead_mode === "parent_session" || mission.lead_mode === "lead_chat");
    const title = agent.role === "lead"
      ? (leadChat ? `使命 · ${mission.title}` : `使命主控 · ${mission.title}`)
      : `使命成员 · ${agent.name}`;
    const { session, instanceId } = await createSessionFromSpec(
      this.runtime,
      this.instances,
      {
        ...(body.instance_id !== undefined ? { instance_id: body.instance_id } : {}),
        harness_id: body.harness_id,
        model: body.model,
        effort: body.effort,
        permission_mode: body.permission_mode,
        workspace_path: body.workspace_path ?? mission.workspace_path ?? null,
      },
      title,
      { missionId: mission.id, kind: leadChat ? "user_chat" : "mission_member" },
    );
    const ts = this.now();
    // 新会话不是空的：任务摘要、成果引用、记忆索引首轮注入。
    this.store.updateSession(session.id, {
      pending_handoff: this.buildHandoff(mission, agent.name, body.reason ?? "换绑"),
    });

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
      harness_id: session.harness,
      model: session.model,
      effort: session.effort,
      permission_mode: session.permission_mode,
      harness_slot: session.harness_slot,
      harness_profile: session.harness_profile,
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

    // 团队行跟着换：成员行指新会话，lead 换绑时团队父会话也换。
    // 以前只换 agent binding，团队 worker 还在往旧会话投递。
    if (oldSessionId !== null && mission.team_id) {
      const member = this.store.listTeamMembers(mission.team_id).find((m) => m.session_id === oldSessionId && !m.removed_at);
      if (member !== undefined) {
        this.store.updateTeamMember(member.id, {
          session_id: session.id,
          harness_id: session.harness,
          harness_slot: session.harness_slot,
          harness_profile: session.harness_profile,
          model: session.model,
          effort: session.effort,
          permission_mode: session.permission_mode,
          instance_id: instanceId,
          status: "idle",
          last_error_json: null,
          updated_at: ts,
        });
        if (member.role === "lead") {
          this.store.updateTeam(mission.team_id, { parent_session_id: session.id, updated_at: ts });
        }
      }
    }
    if (agent.role === "lead") {
      const config = leadConfigOf(mission);
      this.store.updateMission(mission.id, {
        ...(leadChat ? { lead_mode: "lead_chat" } : {}),
        lead_config_json: JSON.stringify({
          ...(config ?? { mode: mission.lead_mode ?? "derived", rehearsal: false }),
          mode: leadChat ? "lead_chat" : (config?.mode ?? mission.lead_mode ?? "derived"),
          session_id: session.id,
          harness_id: session.harness,
          ...(instanceId !== null ? { instance_id: instanceId } : {}),
          model: session.model,
        }),
        updated_at: ts,
      });
      // 老的 lead 聊天还给用户：清掉使命引用，它就是普通会话了，
      // 不会被对账抬成使命成员藏起来。
      if (leadChat && oldSessionId !== null) {
        this.store.updateSession(oldSessionId, { mission_id: null, kind: "user_chat", updated_at: ts });
      }
    }

    const latestAgent = this.store.getAgent(agentId) ?? agent;
    const latestBinding = this.store.getAgentBinding(bindingId) ?? row;
    return {
      agent: this.agentView(latestAgent),
      binding: this.bindingView(latestBinding),
      session: this.runtime.getSession(session.id),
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
    let maxMembers = 8;
    try {
      const contract = JSON.parse(mission.contract_json) as { max_team_members?: number };
      if (typeof contract.max_team_members === "number") maxMembers = contract.max_team_members;
    } catch { /* 契约坏了别在这儿炸，周期会报 */ }
    const body: CreateTeamBody = {
      name: clampTeamName(`使命团队 · ${mission.title}`),
      parent_session_id: parentSessionId,
      lead: spec,
      // B12：主 Agent 工作区不许再默认 null——使命选了项目，团队就用它。
      ...(mission.workspace_path ? { workspace_path: mission.workspace_path } : {}),
      max_members: maxMembers,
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
          const detail = teams.getTeamDetail(fallbackRow.id);
          const leadMemberId = this.pickLeadMemberId(detail.team, detail.members);
          if (leadMemberId !== null) {
            this.store.updateMission(mission.id, {
              team_id: fallbackRow.id,
              updated_at: this.now(),
            });
            return { team: detail.team, leadMemberId };
          }
        }
      }
      throw error;
    }
  }
}
