/**
 * C7 作用域绑定：普通会话不再是孤岛，种子作用域的 grant 由这里发。
 *
 * 病根回顾：CT3 把种子用户作用域写成 shared、授权函数只认显式 grant，
 * 却没规定谁来发 grant，于是普通会话每轮注入「（无授权记忆作用域）」，
 * 自动提取却只进不出。canary 靠手工授权才过，P0 就这么溜了过去。
 *
 * 这里的规矩定死三条：
 * 1. 绑定是服务端按数据库事实对账出来的，不是创建时发一次就忘。
 *    会话种类、工作区、团队成员关系、使命归属、agent binding 都是事实；
 *    事实变了（换工作区、加入团队、成员被移出），下一次记忆访问前
 *    对账就把 auto 授权增减到位。创建时也调一次，所以新会话一出生
 *    就有作用域，不等第一次注入。
 * 2. auto 和 explicit 分开。跨 scope 共享只走用户亲手发的 explicit，
 *    对账永不碰它；同一行用户改过，绑定器就让位。
 * 3. 模型自报什么都不算数。绑定只认可信 session_id 查出来的行，
 *    工具参数里的 scope_id 只是选择目标，authorize 拿对账结果判定。
 *
 * 默认绑定（S3 §6 + 任务书 C7）：
 * - user_chat：用户作用域（读/写/忘）+ 工作区所属项目（有工作区才绑）。
 * - team_member：用户 + 项目（自己的工作区，没有就继承父会话的）+
 *   团队共享（读/写，删不了共享记忆）+ 自己的成员私有（读/写/忘）。
 *   别的成员的私有作用域永远不绑。
 * - mission_member：使命（读/写；lead 可忘，普通成员不行）+ 自己的
 *   成员私有 + 使命团队共享。故意不绑用户作用域和项目——使命是后台
 *   长跑的活，它的经验不该混进用户偏好，跨使命迁移走显式继承
 *   （missions/inheritance.ts 的派生入口），不是混在一个作用域里。
 * - internal（提取/整理/审查员）：零作用域。一次性内部轮次最小权限
 *   就是零，它要的上下文由服务端拼进提示词，不给它自己去捞。
 *
 * 隐私模式（C9）不影响绑定本身：绑着但读不了/写不进，authorize 每次
 * 现查模式。把模式做进绑定里的话，用户切换模式还得等对账，多一处会忘。
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import {
  ERROR_CODES,
  sessionMemoryBindingSchema,
  type LinkWorkspaceProjectBody,
  type MemoryScopeKind,
  type SessionMemoryBinding,
  type WorkspaceProject,
} from "@nexuscore/contracts";
import type { SessionRow, Store } from "../db.js";
import { HttpError } from "../errors.js";
import type { MemoryService } from "./service.js";
import { loc } from "@nexuscore/contracts";

export const USER_SCOPE_ID = "scope_user_default";

interface BoundScope {
  scope_id: string;
  kind: MemoryScopeKind;
  can_read: boolean;
  can_write: boolean;
  can_forget: boolean;
  reason: string;
}

interface SessionFacts {
  session: SessionRow;
  kind: string;
  missionId: string | null;
  teamId: string | null;
  teamName: string | null;
  memberId: string | null;
  memberName: string | null;
  memberRole: string | null;
  agentId: string | null;
  agentName: string | null;
  agentRole: string | null;
  parentWorkspace: string | null;
}

function clampScopeName(name: string): string {
  return name.length > 120 ? name.slice(0, 120) : name;
}

/**
 * 工作区路径归一成查找键。路径只是项目的入口、不是身份（S3 §6），
 * 但入口得认得准：相对路径先绝对化，Windows 大小写不敏感，
 * 末尾分隔符不算数。
 */
export function workspaceKeyOf(workspacePath: string): string {
  let key = resolve(workspacePath);
  // Windows 上同一目录有好几个写法：8.3 短名（RUNNER~1）、长名、
  // git 回的正斜杠。主工作区按用户给的路径进、worktree 按 git 回的
  // common dir 进，不落到真实路径就认不了亲（4088991 的 Windows CI
  // 真挂了这一条）。目录不存在就退回字面归一。
  try {
    key = realpathSync.native(key);
  } catch {
    // 不存在的路径没有真实形态
  }
  while (key.length > 1 && key.endsWith(sep)) key = key.slice(0, -1);
  if (process.platform === "win32") key = key.toLowerCase();
  return key;
}

/**
 * 同一仓库的 Git Worktree 认亲：`git rev-parse --git-common-dir` 对主
 * 工作区和所有 worktree 返回同一个 .git 目录。只在工作区第一次出现时
 * 跑一次（结果落映射表），失败就当普通目录——git 没装、不是仓库、
 * 目录不存在都不该让记忆绑定跟着挂。
 */
function gitCommonDir(workspacePath: string): string | null {
  try {
    if (!existsSync(workspacePath)) return null;
    const out = execFileSync("git", ["-C", workspacePath, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out === "") return null;
    return workspaceKeyOf(resolve(workspacePath, out));
  } catch {
    return null;
  }
}

export class SessionScopeBinder {
  constructor(
    private readonly store: Store,
    private readonly memory: MemoryService,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly newId: () => string = () => randomUUID(),
  ) {}

  // ---------- 归属事实 ----------

  /**
   * 查一个会话的全部归属事实，顺手把会话行本身修复到位。
   *
   * 存量数据里使命团队成员的 mission_id 是空的（teams/service.ts 建会话
   * 时没带），kind 更是全表 user_chat。新代码创建时就写对，这里兜存量：
   * 团队成员关系、missions.team_id、agent binding、审查记录哪个能证明
   * 归属就用哪个，证明不了就保持原样——尤其不看标题。
   */
  private factsFor(sessionId: string): SessionFacts | null {
    const session = this.store.getSession(sessionId);
    if (session === undefined) return null;
    const db = this.store.db;

    const member = db
      .prepare(
        `SELECT m.id, m.team_id, m.name, m.role, t.name AS team_name, t.parent_session_id
         FROM team_members m JOIN teams t ON t.id = m.team_id
         WHERE m.session_id = ? AND m.removed_at IS NULL
         ORDER BY (t.status IN ('active','paused')) DESC, m.created_at DESC LIMIT 1`,
      )
      .get(sessionId) as
      | {
          id: string;
          team_id: string;
          name: string;
          role: string;
          team_name: string;
          parent_session_id: string;
        }
      | undefined;

    const binding = db
      .prepare(
        `SELECT b.agent_id, b.mission_id, a.name AS agent_name, a.role AS agent_role
         FROM agent_bindings b JOIN agents a ON a.id = b.agent_id
         WHERE b.session_id = ? AND b.status = 'active'
         ORDER BY b.created_at DESC LIMIT 1`,
      )
      .get(sessionId) as
      | { agent_id: string; mission_id: string | null; agent_name: string; agent_role: string }
      | undefined;

    const isReviewer = this.store.findReviewRunByReviewerSession(sessionId) !== undefined;

    // 使命归属：会话行自己写的优先，其次 agent binding，最后「这个团队
    // 是某个使命的团队」。最后一条正是存量使命成员漏进普通列表的修复。
    let missionId = session.mission_id ?? binding?.mission_id ?? null;
    if (missionId === null && member !== undefined) {
      const row = db
        .prepare("SELECT id FROM missions WHERE team_id = ? ORDER BY created_at ASC LIMIT 1")
        .get(member.team_id) as { id: string } | undefined;
      missionId = row?.id ?? null;
    }

    let kind = session.kind ?? "user_chat";
    // 【接缝5·B11 已定，待青柠确认】使命 lead 身份按任务书 B1 推荐
    // 设计：lead_mode=parent_session/lead_chat 时 lead 就是用户能
    // 直接说话的那个会话本人，kind 保持 user_chat，只多一个使命
    // 引用和 lead 角色（agent binding + 团队 lead 行证明）。derived
    // 是用户显式选的独立 lead，存量使命（lead_mode null）的内部
    // lead 会话也不偷偷改身份，两者都是 mission_member。判定只认
    // 服务端写的 lead_mode 和 binding 角色，模型自报不算数。
    const missionRow = missionId === null ? undefined : this.store.getMission(missionId);
    const leadMode = missionRow?.lead_mode ?? null;
    const isLeadChat =
      missionId !== null &&
      (leadMode === "parent_session" || leadMode === "lead_chat") &&
      (binding?.agent_role === "lead" ||
        (binding === undefined && member?.role === "lead" && member.team_id === missionRow?.team_id));
    if (isReviewer) kind = "internal";
    else if (kind === "internal") {
      // 服务端内部会话（提取/整理）保持零记忆，别被成员关系之类抬回去。
    } else if (isLeadChat) {
      kind = "user_chat";
    } else if (missionId !== null && (member !== undefined || binding !== undefined || kind !== "user_chat")) {
      kind = "mission_member";
    } else if (member !== undefined && member.role === "lead" && member.parent_session_id === sessionId && missionId === null) {
      // B5：普通团队的 lead 就是父会话本人，kind 保持 user_chat。
      // 把它抬成 team_member 会让它从普通会话列表里消失——用户正聊着
      // 的会话组个队就不见了，那是最糟的体验。团队作用域钥匙照发。
      kind = "user_chat";
    } else if (member !== undefined) {
      kind = missionId !== null ? "mission_member" : "team_member";
    } else if (kind === "mission_member" && missionId === null) {
      kind = "team_member";
    }
    // kind 明确写过就不再往下降：建团队时成员会话先于成员行出生，创建
    // 那一刻查不到成员关系，降成普通会话就得等下一次对账才修回来。钥匙
    // 本来就按成员关系重算，移出团队后团队钥匙照样被收走，kind 留着无妨。
    // 带 mission_id 但查不到成员/binding 的存量会话（比如手工建的使命
    // 工作会话）按使命成员对待：进使命作用域和使命预算，不进普通列表。
    // 唯一的例外是上面认定的 lead 本人。
    if (kind === "user_chat" && missionId !== null && !isLeadChat) kind = "mission_member";

    if (kind !== (session.kind ?? "user_chat") || missionId !== (session.mission_id ?? null)) {
      this.store.updateSession(sessionId, { kind, mission_id: missionId });
      session.kind = kind;
      session.mission_id = missionId;
    }

    const parent =
      member === undefined ? undefined : this.store.getSession(member.parent_session_id);
    return {
      session,
      kind,
      missionId,
      teamId: member?.team_id ?? null,
      teamName: member?.team_name ?? null,
      memberId: member?.id ?? null,
      memberName: member?.name ?? null,
      memberRole: member?.role ?? null,
      agentId: binding?.agent_id ?? null,
      agentName: binding?.agent_name ?? null,
      agentRole: binding?.agent_role ?? null,
      parentWorkspace: parent?.workspace_path ?? null,
    };
  }

  /**
   * 启动时把存量会话的归属全修复一遍。不做这步的话，使命成员要等到
   * 有人碰它的记忆才从普通列表里消失——列表本身就是用户先看到的东西。
   */
  repairAllSessions(): number {
    let repaired = 0;
    for (const row of this.store.listAllSessions()) {
      const before = `${row.kind ?? "user_chat"}|${row.mission_id ?? ""}`;
      const facts = this.factsFor(row.id);
      if (facts !== null && `${facts.kind}|${facts.missionId ?? ""}` !== before) repaired += 1;
    }
    return repaired;
  }

  // ---------- 项目 ----------

  /**
   * 工作区 → 项目。第一次见到就建稳定 UUID 和 project 作用域；
   * 是 Git 仓库的话先拿 common dir 认亲，同一仓库的 worktree
   * 自动进同一项目，认不出来（bare、git 没装）用户还能显式关联。
   */
  projectForWorkspace(workspacePath: string): WorkspaceProject {
    const key = workspaceKeyOf(workspacePath);
    const existing = this.memory.store.getProjectWorkspace(key);
    if (existing !== undefined) {
      return {
        project_id: existing.project_id,
        scope_id: existing.scope_id,
        workspace_path: existing.workspace_path,
        origin: existing.origin as WorkspaceProject["origin"],
      };
    }

    const ts = this.now();
    const common = gitCommonDir(resolve(workspacePath));
    if (common !== null) {
      const kin = this.memory.store.getProjectWorkspace(`git:${common}`);
      if (kin !== undefined) {
        this.memory.store.upsertProjectWorkspace({
          workspace_key: key,
          project_id: kin.project_id,
          scope_id: kin.scope_id,
          workspace_path: resolve(workspacePath),
          origin: "git_common_dir",
          created_at: ts,
          updated_at: ts,
        });
        return {
          project_id: kin.project_id,
          scope_id: kin.scope_id,
          workspace_path: resolve(workspacePath),
          origin: "git_common_dir",
        };
      }
    }

    const projectId = this.newId();
    const scopeId = `scope_project_${projectId}`;
    this.memory.ensureScopeById(scopeId, {
      kind: "project",
      owner: "owner",
      name: clampScopeName(`项目：${basename(resolve(workspacePath)) || workspacePath}`),
      access_policy: "granted",
    });
    this.memory.store.upsertProjectWorkspace({
      workspace_key: key,
      project_id: projectId,
      scope_id: scopeId,
      workspace_path: resolve(workspacePath),
      origin: "auto",
      created_at: ts,
      updated_at: ts,
    });
    if (common !== null) {
      // 仓库的认亲锚点。workspace_path 记第一个工作区，方便人看。
      this.memory.store.upsertProjectWorkspace({
        workspace_key: `git:${common}`,
        project_id: projectId,
        scope_id: scopeId,
        workspace_path: resolve(workspacePath),
        origin: "git_common_dir",
        created_at: ts,
        updated_at: ts,
      });
    }
    return { project_id: projectId, scope_id: scopeId, workspace_path: resolve(workspacePath), origin: "auto" };
  }

  /**
   * 用户显式把工作区关联到已有项目（S3-10）。已经自动建过项目的
   * 工作区也能改嫁：旧项目作用域和里面的记忆原样留着，只是这个
   * 工作区的会话以后绑新项目——合并记忆是用户自己的决定，不替他搬。
   */
  linkWorkspaceToProject(body: LinkWorkspaceProjectBody): WorkspaceProject {
    const target =
      body.scope_id !== undefined
        ? this.memory.store.findProjectByScope(body.scope_id)
        : this.memory.store.listProjectWorkspaces(body.project_id)[0];
    if (target === undefined) {
      throw new HttpError(
        ERROR_CODES.MEMORY_SCOPE_NOT_FOUND,
        loc("要关联的项目不存在", "The project to link doesn't exist"),
        loc("先让那个项目的工作区建过会话，或者检查 project_id / scope_id", "Create a session in that project's workspace first, or check project_id / scope_id"),
      );
    }
    const ts = this.now();
    const key = workspaceKeyOf(body.workspace_path);
    const existing = this.memory.store.getProjectWorkspace(key);
    this.memory.store.upsertProjectWorkspace({
      workspace_key: key,
      project_id: target.project_id,
      scope_id: target.scope_id,
      workspace_path: resolve(body.workspace_path),
      origin: "explicit",
      created_at: existing?.created_at ?? ts,
      updated_at: ts,
    });
    return {
      project_id: target.project_id,
      scope_id: target.scope_id,
      workspace_path: resolve(body.workspace_path),
      origin: "explicit",
    };
  }

  // ---------- 对账 ----------

  private ensureScope(id: string, kind: MemoryScopeKind, name: string): void {
    this.memory.ensureScopeById(id, {
      kind,
      owner: "owner",
      name: clampScopeName(name),
      access_policy: "granted",
    });
  }

  /**
   * 对账一个会话的自动绑定，并把结果落成 auto 授权行。
   * 会话不存在返回 null（调用方据此拒绝，别给不存在的会话发任何东西）。
   */
  bindSession(sessionId: string): SessionMemoryBinding | null {
    const facts = this.factsFor(sessionId);
    if (facts === null) return null;

    const scopes: BoundScope[] = [];
    let projectId: string | null = null;
    let extractionScopeId: string | null = null;
    const add = (scope: BoundScope) => {
      if (!scopes.some((s) => s.scope_id === scope.scope_id)) scopes.push(scope);
    };

    if (facts.kind !== "internal") {
      const workspace = facts.session.workspace_path ?? facts.parentWorkspace;

      if (facts.kind === "mission_member" && facts.missionId !== null) {
        const mission = this.store.getMission(facts.missionId);
        const missionScope = `scope_mission_${facts.missionId}`;
        this.ensureScope(missionScope, "mission", `使命：${mission?.title ?? facts.missionId}`);
        const isLead = facts.agentRole === "lead";
        add({
          scope_id: missionScope,
          kind: "mission",
          can_read: true,
          can_write: true,
          // 使命的长期历史不是某个成员一句话能删的；lead 和用户可以。
          can_forget: isLead,
          reason: isLead ? "mission_lead" : "mission_member",
        });
        extractionScopeId = missionScope;

        // 使命团队：成员会话绑自己的团队；lead 会话本身不是团队成员，
        // 但它要看得见团队共享经验，所以按 missions.team_id 补绑。
        const teamId = facts.teamId ?? mission?.team_id ?? null;
        if (teamId !== null) {
          const team = this.store.getTeam(teamId);
          if (team !== undefined) {
            const teamScope = `scope_team_${teamId}`;
            this.ensureScope(teamScope, "team", `团队：${team.name}`);
            add({
              scope_id: teamScope,
              kind: "team",
              can_read: true,
              can_write: true,
              can_forget: false,
              reason: facts.teamId !== null ? "team_member" : "mission_lead_team",
            });
            if (facts.teamId === null) {
              facts.teamId = teamId;
              facts.teamName = team.name;
            }
          }
        }
      } else {
        // 普通会话和普通团队成员：用户作用域永远在，种子 grant 就在这里发。
        add({
          scope_id: USER_SCOPE_ID,
          kind: "user",
          can_read: true,
          can_write: true,
          can_forget: true,
          reason: "user_default",
        });
        extractionScopeId = USER_SCOPE_ID;
        if (workspace !== null && workspace !== "") {
          const project = this.projectForWorkspace(workspace);
          projectId = project.project_id;
          add({
            scope_id: project.scope_id,
            kind: "project",
            can_read: true,
            can_write: true,
            can_forget: true,
            reason: "workspace_project",
          });
          // 在项目里干的活，提取进项目，不再一律糊进用户作用域。
          extractionScopeId = project.scope_id;
        }
        if (facts.teamId !== null) {
          const teamScope = `scope_team_${facts.teamId}`;
          this.ensureScope(teamScope, "team", `团队：${facts.teamName ?? facts.teamId}`);
          add({
            scope_id: teamScope,
            kind: "team",
            can_read: true,
            can_write: true,
            can_forget: false,
            reason: "team_member",
          });
          // lead 本人（user_chat）的日常提取仍进项目/用户作用域；
          // 真成员的活才进团队作用域。
          if (facts.kind === "team_member") extractionScopeId = teamScope;
        }
        // B11 接缝5：使命 lead 本人（user_chat）还要拿使命和使命
        // 团队的钥匙，不然它读不到自己使命的记忆。日常提取仍进
        // 项目/用户（沿 B5 团队 lead 的先例），使命经验靠计划和
        // 记忆工具显式写进使命作用域——这一条标了待青柠确认，
        // 见 docs/MISSION_B1112.md。
        if (facts.missionId !== null && facts.agentRole === "lead") {
          const mission = this.store.getMission(facts.missionId);
          const missionScope = `scope_mission_${facts.missionId}`;
          this.ensureScope(missionScope, "mission", `使命：${mission?.title ?? facts.missionId}`);
          add({
            scope_id: missionScope,
            kind: "mission",
            can_read: true,
            can_write: true,
            can_forget: true,
            reason: "mission_lead",
          });
          const teamId = facts.teamId ?? mission?.team_id ?? null;
          if (teamId !== null && facts.teamId === null) {
            const team = this.store.getTeam(teamId);
            if (team !== undefined) {
              const teamScope = `scope_team_${teamId}`;
              this.ensureScope(teamScope, "team", `团队：${team.name}`);
              add({
                scope_id: teamScope,
                kind: "team",
                can_read: true,
                can_write: true,
                can_forget: false,
                reason: "mission_lead_team",
              });
              facts.teamId = teamId;
              facts.teamName = team.name;
            }
          }
        }
      }

      // 成员私有作用域：身份用成员 id 或 agent id（都稳定），不用会话 id，
      // 这样换绑新会话经验还在。别的成员的私有作用域这里永远不会出现。
      const privateId = facts.agentId ?? facts.memberId;
      if (privateId !== null) {
        const agentScope = `scope_agent_${privateId}`;
        this.ensureScope(
          agentScope,
          "agent",
          `成员：${facts.agentName ?? facts.memberName ?? privateId}`,
        );
        add({
          scope_id: agentScope,
          kind: "agent",
          can_read: true,
          can_write: true,
          can_forget: true,
          reason: "member_private",
        });
      }
    }

    this.reconcileGrants(sessionId, scopes);
    return sessionMemoryBindingSchema.parse({
      session_id: sessionId,
      kind: facts.kind,
      mission_id: facts.missionId,
      team_id: facts.teamId,
      member_id: facts.memberId,
      agent_id: facts.agentId,
      project_id: projectId,
      scopes,
      extraction_scope_id: extractionScopeId,
    });
  }

  /**
   * auto 授权对账：该有的补上、不该有的删掉、explicit 一根手指头不碰。
   * 用户亲手把某个作用域改成全拒也是 explicit——那是他的决定，
   * 绑定器不许下一轮又悄悄发回来。
   */
  private reconcileGrants(sessionId: string, wanted: readonly BoundScope[]): void {
    const store = this.memory.store;
    const wantedIds = new Set(wanted.map((s) => s.scope_id));
    store.transaction(() => {
      for (const row of store.listGrantsForPrincipal("session", sessionId)) {
        if ((row.origin ?? "explicit") === "auto" && !wantedIds.has(row.scope_id)) {
          store.deleteScopeGrant(row.scope_id, "session", sessionId);
        }
      }
      for (const scope of wanted) {
        const row = store.getScopeGrant(scope.scope_id, "session", sessionId);
        if (row !== undefined && (row.origin ?? "explicit") !== "auto") continue;
        if (
          row !== undefined &&
          Number(row.can_read) === (scope.can_read ? 1 : 0) &&
          Number(row.can_write) === (scope.can_write ? 1 : 0) &&
          Number(row.can_forget) === (scope.can_forget ? 1 : 0)
        ) {
          continue;
        }
        store.upsertScopeGrant({
          id: row?.id ?? this.newId(),
          scope_id: scope.scope_id,
          principal_kind: "session",
          principal_id: sessionId,
          can_read: scope.can_read ? 1 : 0,
          can_write: scope.can_write ? 1 : 0,
          can_forget: scope.can_forget ? 1 : 0,
          origin: "auto",
          created_at: row?.created_at ?? this.now(),
        });
      }
    });
  }

  /** 使命主控会话吗（自动提取要跳过它：周期计划自己直写使命记忆）。 */
  isMissionLeadSession(sessionId: string): boolean {
    const facts = this.factsFor(sessionId);
    return facts !== null && facts.agentRole === "lead";
  }
}
