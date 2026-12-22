// CT4-BE-03：NM4 记忆作用域自动供给（mission / agent / team）与授权（docs/CT4_SPEC.md §4.2）。
// 全部按确定性 id 幂等建 scope，并以 owner 身份幂等 upsert grant；重复调用不重复建 scope/授权。
//
// C7 之后这里不再是会话钥匙的唯一来源：会话的自动绑定由 scope-binding.ts
// 按归属事实对账（团队成员没传 memberSessionIds 也照样有钥匙）。这里继续
// 负责 agent 主体的授权（执行器按 agent 身份读使命索引）和提前把作用域建好；
// 它发的 grant 一律标 auto，用户亲手改过的行不会被覆盖。
import type { GrantMemoryScopeBody } from "@nexuscore/contracts";
import type { MemoryService } from "./service.js";

/** 作用域名称上限（createMemoryScopeBodySchema：1..120）；超长标题安全截断。 */
function clampScopeName(name: string): string {
  return name.length > 120 ? name.slice(0, 120) : name;
}

/** 记忆作用域供给器：确定性 scope id + 主体授权。 */
export class MemoryProvisioner {
  private readonly memory: MemoryService;

  constructor(options: { memory: MemoryService }) {
    this.memory = options.memory;
  }

  /** 服务端自动授权（auto；explicit 行不覆盖）。 */
  private grant(scopeId: string, body: GrantMemoryScopeBody): void {
    this.memory.grantScopeAuto(scopeId, body);
  }

  /** 确保 Agent 自身作用域存在，并授予该 agent 读/写/遗忘权限。 */
  ensureAgentScope(agent: { id: string; name: string }): string {
    const scopeId = `scope_agent_${agent.id}`;
    this.memory.ensureScopeById(scopeId, {
      kind: "agent",
      owner: "owner",
      name: clampScopeName(`成员：${agent.name}`),
      access_policy: "granted",
    });
    this.grant(scopeId, {
      principal_kind: "agent",
      principal_id: agent.id,
      can_read: true,
      can_write: true,
      can_forget: true,
    });
    return scopeId;
  }

  /** 确保团队作用域存在，并为给定成员会话授予读/写权限（缺省无 session 授权）。 */
  ensureTeamScope(
    teamId: string,
    input?: { name?: string | null; memberSessionIds?: string[] },
  ): string {
    const scopeId = `scope_team_${teamId}`;
    this.memory.ensureScopeById(scopeId, {
      kind: "team",
      owner: "owner",
      name: clampScopeName(`团队：${input?.name ?? teamId}`),
      access_policy: "granted",
    });
    for (const sessionId of input?.memberSessionIds ?? []) {
      this.grant(scopeId, {
        principal_kind: "session",
        principal_id: sessionId,
        can_read: true,
        can_write: true,
        can_forget: false,
      });
    }
    return scopeId;
  }

  /** 确保使命作用域 + 主 Agent 作用域（+ 可选团队作用域）及其会话授权。 */
  ensureMissionScopes(
    mission: { id: string; title: string },
    opts: {
      leadAgentId: string;
      leadAgentName?: string | null;
      leadSessionId?: string | null;
      teamId?: string | null;
      teamName?: string | null;
      teamMemberSessionIds?: string[];
    },
  ): { missionScopeId: string; leadAgentScopeId: string; teamScopeId: string | null } {
    const missionScopeId = `scope_mission_${mission.id}`;
    this.memory.ensureScopeById(missionScopeId, {
      kind: "mission",
      owner: "owner",
      name: clampScopeName(`使命：${mission.title}`),
      access_policy: "granted",
    });
    this.grant(missionScopeId, {
      principal_kind: "agent",
      principal_id: opts.leadAgentId,
      can_read: true,
      can_write: true,
      can_forget: true,
    });

    const leadAgentScopeId = this.ensureAgentScope({
      id: opts.leadAgentId,
      name: opts.leadAgentName ?? "主 Agent",
    });

    if (opts.leadSessionId !== undefined && opts.leadSessionId !== null && opts.leadSessionId !== "") {
      for (const scopeId of [missionScopeId, leadAgentScopeId]) {
        this.grant(scopeId, {
          principal_kind: "session",
          principal_id: opts.leadSessionId,
          can_read: true,
          can_write: true,
          can_forget: false,
        });
      }
    }

    let teamScopeId: string | null = null;
    if (opts.teamId !== undefined && opts.teamId !== null && opts.teamId !== "") {
      teamScopeId = this.ensureTeamScope(opts.teamId, {
        name: opts.teamName ?? null,
        memberSessionIds: opts.teamMemberSessionIds ?? [],
      });
    }
    return { missionScopeId, leadAgentScopeId, teamScopeId };
  }

  /** 给任意已存在作用域授予会话读/写权限（默认可写）。 */
  grantSessionToScope(scopeId: string, sessionId: string, opts?: { canWrite?: boolean }): void {
    this.grant(scopeId, {
      principal_kind: "session",
      principal_id: sessionId,
      can_read: true,
      can_write: opts?.canWrite ?? true,
      can_forget: false,
    });
  }

  /** 给使命作用域授予会话读/写权限（默认可写）。 */
  grantSessionToMissionScope(missionId: string, sessionId: string, opts?: { canWrite?: boolean }): void {
    this.grantSessionToScope(`scope_mission_${missionId}`, sessionId, opts);
  }
}
