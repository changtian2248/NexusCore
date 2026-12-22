/**
 * B5 团队工具：lead 自己组队，成员真讨论。
 *
 * 身份只从轮次凭据的 session_id 来，团队和成员行每次调用现查——清单
 * 是轮次开始时裁的，但 lead 会在同一轮里先建队再派活，归属写死在
 * 凭据里就干不了这件事。现查也意味着成员被移除后旧钥匙立刻失效。
 *
 * 角色校验全在服务端（B5-4）：成员改不了别人的任务，建不了队、加不
 * 了人、裁决不了；lead 是父会话主模型本人。工具里没有「批准」——超
 * 授权进审批表，批准只能从主人面 API 进来。
 *
 * 语义来源（独立设计，没读 cc-haha 源码）见 docs/TEAM_TOOLS_B45.md：
 * Claude Code 官方 agent teams 文档、S1 §6/§18.3 必须语义、任务书 B5。
 */
import { ERROR_CODES, acceptanceCheckSchema, type LocalizedText, type AcceptanceCheck, type AddTeamMemberBody, type TeamArtifact } from "@nexuscore/contracts";
import { listAcceptanceRuns } from "./acceptance.js";
import { latestHandoff } from "./handoff.js";
import type { Store, TeamMemberRow, TeamRow } from "../db.js";
import { isFullAccessChoice } from "../approvals/permissions.js";
import { HttpError } from "../errors.js";
import type { ToolCallContext, ToolDefinition } from "../tool-bridge/types.js";
import { memberView, taskView, type TeamService } from "./service.js";
import { loc } from "@nexuscore/contracts";
import { evaluateChildPermission } from "../security/parent-permission.js";

export interface TeamToolsDeps {
  store: Store;
  teams: () => TeamService | null;
  instances: () => { instanceForSession(sessionId: string): string | null } | null;
}

function forbidden(message: string | LocalizedText, hint: string | LocalizedText): HttpError {
  return new HttpError(ERROR_CODES.AUTH_FORBIDDEN, message, hint);
}
function invalid(message: string | LocalizedText, hint?: string | LocalizedText): HttpError {
  return new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, message, hint);
}

const str = (args: Record<string, unknown>, key: string): string | undefined =>
  typeof args[key] === "string" && (args[key] as string).trim() !== "" ? (args[key] as string) : undefined;
const reqStr = (args: Record<string, unknown>, key: string): string => {
  const v = str(args, key);
  if (v === undefined) throw invalid(loc(`${key} 必填`, `${key} is required`));
  return v;
};
const num = (args: Record<string, unknown>, key: string): number | undefined =>
  typeof args[key] === "number" && Number.isFinite(args[key]) ? Math.trunc(args[key] as number) : undefined;
const strList = (args: Record<string, unknown>, key: string): string[] | undefined =>
  Array.isArray(args[key])
    ? (args[key] as unknown[]).filter((v): v is string => typeof v === "string")
    : undefined;

interface Actor {
  team: TeamRow;
  member: TeamMemberRow;
  isLead: boolean;
}

export function teamToolDefinitions(deps: TeamToolsDeps): ToolDefinition[] {
  const service = (): TeamService => {
    const teams = deps.teams();
    if (teams === null) {
      throw new HttpError(ERROR_CODES.TEAM_NOT_FOUND, loc("团队服务还没起来", "The team service isn't up yet"), loc("如实告诉用户团队工具这轮用不了", "Tell the user plainly that team tools aren't available this turn"));
    }
    return teams;
  };

  /** 现查调用者现在是哪个团队的谁。没团队就明说下一步，不装。 */
  const actorOf = (ctx: ToolCallContext): Actor => {
    const member = deps.store.currentTeamMemberForSession(ctx.credential.session_id);
    if (member === undefined) {
      throw new HttpError(
        ERROR_CODES.TEAM_NOT_FOUND,
        loc("你现在不在任何活动团队里", "You aren't in any active team right now"),
        loc("你是主会话的话先用 nexus_team_create_team 建队（你就是 lead），再加成员派活", "If you're the main session, create a team with nexus_team_create_team first (you're the lead), then add members and dispatch work"),
      );
    }
    const team = deps.store.getTeam(member.team_id) as TeamRow;
    const row = deps.store.getTeamMember(member.id) as TeamMemberRow;
    return { team, member: row, isLead: row.role === "lead" };
  };

  const leadOnly = (actor: Actor, what: string): void => {
    if (!actor.isLead) {
      throw forbidden(loc(`只有 lead 能${what}`, `Only the lead can ${what}`), loc("把需求发消息给 lead，让它决定", "Message the lead with what you need and let it decide"));
    }
  };

  /** 按 id 或名字找成员（模型记名字比记 UUID 牢）。 */
  const resolveMember = (teamId: string, ref: string): TeamMemberRow => {
    const members = deps.store.listTeamMembers(teamId).filter((m) => !m.removed_at);
    const found =
      members.find((m) => m.id === ref) ??
      members.find((m) => m.name === ref) ??
      (ref === "lead" ? members.find((m) => m.role === "lead") : undefined);
    if (found === undefined) {
      throw invalid(
        loc(`团队里没有「${ref}」`, `There's no “${ref}” on the team`),
        loc(`当前成员：${members.map((m) => `${m.name}(${m.id})`).join("、")}`, `Current members: ${members.map((m) => `${m.name}(${m.id})`).join("、")}`),
      );
    }
    return found;
  };

  const teamSnapshot = (actor: Actor): Record<string, unknown> => {
    const detail = service().getTeamDetail(actor.team.id);
    return {
      team: detail.team,
      you: { member_id: actor.member.id, name: actor.member.name, role: actor.member.role },
      members: detail.members.filter((m) => !m.removed_at),
      tasks: detail.tasks,
    };
  };

  const defs: Array<Omit<ToolDefinition, "mcp_name" | "affiliations">> = [
    {
      name: "nexus_team.create_team",
      side_effect: true,
      description:
        "为当前会话建一个持久团队，你（主会话主模型）就是 lead，不会另开一个陌生人当队长。用户给了值得分工的目标时用它：先跟用户对齐方案（谁干什么、预算），然后建队、用 spawn_member 加成员、用 create_task 派带依赖的任务。简单活别组队，团队有协调成本。一个会话同时只能有一个活动团队。",
      input_schema: {
        type: "object",
        properties: {
          name: { type: "string", description: "团队名" },
          lead_name: { type: "string", description: "你在队里的名字，默认 lead" },
          max_members: { type: "integer", description: "成员上限（含你），默认 8；超了要用户审批" },
          discussion_turn_budget: { type: "integer", description: "消息讨论轮次上限，默认 40" },
          workspace_path: { type: "string", description: "项目目录；不写继承当前会话。没项目目录的团队只能做纯讨论，声明了文件工作的任务会被拦下" },
        },
        required: ["name"],
        additionalProperties: false,
      },
      budget: "none",
      handler: async (ctx, args) => {
        const existing = deps.store.currentTeamMemberForSession(ctx.credential.session_id);
        if (existing !== undefined) {
          throw new HttpError(
            ERROR_CODES.TEAM_ALREADY_ACTIVE,
            loc(`你已经在团队「${existing.team_name}」里了`, `You're already in team “${existing.team_name}”`),
            loc("直接用现有团队，或者先收尾它", "Use the existing team directly, or wrap it up first"),
          );
        }
        const session = deps.store.getSession(ctx.credential.session_id);
        if (session === undefined) {
          throw invalid(loc("父会话不存在，无法派生新成员", "Parent session doesn't exist; can't spawn a member"));
        }
        if (session === undefined) throw invalid(loc("会话不存在", "The session doesn't exist"));
        if ((session.kind ?? "user_chat") === "team_member" || (session.kind ?? "") === "internal") {
          throw forbidden(loc("成员/内部会话不能再建队", "Member and internal sessions can't create teams"), loc("建队是主会话的事", "Creating teams is the main session's job"));
        }
        const created = await service().createTeam({
          name: reqStr(args, "name"),
          parent_session_id: session.id,
          lead: { name: str(args, "lead_name") ?? "lead", harness_id: session.harness },
          ...(num(args, "max_members") !== undefined ? { max_members: num(args, "max_members") } : {}),
          ...(num(args, "discussion_turn_budget") !== undefined
            ? { discussion_turn_budget: num(args, "discussion_turn_budget") }
            : {}),
          ...(str(args, "workspace_path") ? { workspace_path: str(args, "workspace_path") } : {}),
        });
        return {
          ...created,
          note: "你就是 lead（这个会话本人）。现在用 nexus_team_spawn_member 加成员，再派任务。",
        };
      },
    },
    {
      name: "nexus_team.status",
      description: "看团队全貌：成员、任务状态、讨论预算、你是谁。做决定前先看它，别凭印象派活。",
      input_schema: { type: "object", properties: {}, additionalProperties: false },
      budget: "none",
      handler: (ctx) => teamSnapshot(actorOf(ctx)),
    },
    {
      name: "nexus_team.spawn_member",
      side_effect: true,
      description:
        "lead 专用：加一个持久成员（独立原生会话，能和所有人互发消息，不是用完即弃的子代理）。不写执行器就继承你的实例和执行器，这通常就是对的；要换家/换模型才写 harness_id/instance_id/model。brief 是给它的第一条私信，写清它负责什么、关键背景只在它那儿的信息也放这里——它看不到你的对话历史。超过成员上限、或给成员完全放行（full_access 等）会进用户审批收件箱，你批不了自己。permission_mode 用统一预设（read_only/workspace/ask/full_access），表达不了的组合会被当场拒。",
      input_schema: {
        type: "object",
        properties: {
          name: { type: "string", description: "成员名，队内唯一，起个能认的" },
          brief: { type: "string", description: "可选：第一条私信，背景和职责。它看不到你的对话" },
          harness_id: { type: "string" },
          instance_id: { type: "string", description: "执行器实例（供应商/钥匙都在里面）" },
          model: { type: "string" },
          effort: { type: "string" },
          permission_mode: { type: "string" },
          writable_scope: { type: "array", items: { type: "string" }, description: "成员级可写范围（相对路径/glob）；和任务级取交集，程序合并前核对。空数组=只读成员" },
          workspace_path: { type: "string", description: "成员自己的项目目录，不写继承团队" },
        },
        required: ["name"],
        additionalProperties: false,
      },
      budget: "required",
      handler: async (ctx, args) => {
        const actor = actorOf(ctx);
        leadOnly(actor, "加成员");
        const session = deps.store.getSession(ctx.credential.session_id);
        if (session === undefined) {
          throw invalid(loc("父会话不存在，无法派生新成员", "Parent session doesn't exist; can't spawn a member"));
        }
        const inheritedInstance =
          str(args, "instance_id") ??
          (str(args, "harness_id") === undefined
            ? (deps.instances()?.instanceForSession(ctx.credential.session_id) ?? undefined)
            : undefined);
        const spec: AddTeamMemberBody = {
          name: reqStr(args, "name"),
          harness_id: str(args, "harness_id") ?? session?.harness ?? actor.member.harness_id,
          ...(inheritedInstance ? { instance_id: inheritedInstance } : {}),
          ...(str(args, "model") ? { model: str(args, "model") } : {}),
          ...(str(args, "effort") ? { effort: str(args, "effort") } : {}),
          // C2：没指定就继承 lead 的权限，不落到默认 workspace。
          ...((str(args, "permission_mode") ?? session?.permission_mode) ? { permission_mode: str(args, "permission_mode") ?? session!.permission_mode! } : {}),
          ...(Array.isArray(args["writable_scope"]) ? { writable_scope: strList(args, "writable_scope") ?? [] } : {}),
          ...(str(args, "workspace_path") ? { workspace_path: str(args, "workspace_path") } : {}),
        };
        const active = deps.store.listTeamMembers(actor.team.id).filter((m) => !m.removed_at);
        // A7 接缝：完全放行要用户显式确认，lead 用工具加人是模型发起的，
        // 不是「用户在成员配置里定的」——内部路径免确认的理由在这里不成立。
        // 超上限和完全放行都进统一审批收件箱，批准了才真建人。
        const overLimit = active.length >= (actor.team.max_members ?? 8);
        const fullAccess = isFullAccessChoice(spec.permission_mode ?? null);
        // C2 父子权限：以前只有完全放行进审批，只读 lead 给成员
        // workspace 就直接建出来了，工作区路径也没人拦。现在等级
        // 和路径一起判，凭据目录直接拒。
        const child = evaluateChildPermission({
          parentMode: session?.permission_mode,
          childMode: spec.permission_mode,
          childWorkspace: spec.workspace_path,
          allowedRoots: [session?.workspace_path, actor.team.workspace_path],
        });
        if (child.action === "deny") {
          throw forbidden(
            loc(child.reasons.join("；"), "That member workspace points at a credential or data directory. There's no legitimate use for that path, so it's refused outright"),
            loc("把成员工作区指到项目目录", "Point the member workspace at a project directory"),
          );
        }
        if (overLimit || fullAccess || child.action === "approval") {
          const approval = service().requestApproval(
            actor.team.id,
            "spawn_member",
            actor.member.id,
            { spec: spec as unknown as Record<string, unknown>, brief: str(args, "brief") ?? null },
            `lead 想加成员「${spec.name}」，超出了它自己的授权：${[
              ...(overLimit ? [`成员已达上限 ${actor.team.max_members ?? 8}`] : []),
              ...child.reasons,
            ].join("；") || "要完全放行"}`,
          );
          return {
            status: "pending_approval",
            approval,
            note: "超授权了，等用户在 NexusCore 审批收件箱里批准。你不能自批，也别跟用户说人已经加上了。",
          };
        }
        const member = await service().addMember(actor.team.id, spec);
        const brief = str(args, "brief");
        if (brief !== undefined) {
          service().sendMessage(
            actor.team.id,
            { from_member_id: actor.member.id, kind: "dm", to_member_id: member.id, body: brief },
            { fromTool: true },
          );
        }
        return { member, brief_sent: brief !== undefined };
      },
    },
    {
      name: "nexus_team.create_task",
      side_effect: true,
      description:
        "建任务并指派。depends_on 写前置任务 id，下游会等前置验收通过并合并后才开工，并收到它的完整交接包。描述要自包含：成员看不到你的对话。写代码的任务尽量给 acceptance_checks——程序会在隔离区真跑命令判卷，成员口头说测试过了不算；你提的新命令要用户在审批收件箱批一次（项目记住的不用重复批），批之前任务不启动。writable_scope 是真强制的：范围外变更整单进 review。空数组=只读快照任务。关键信息只在某个成员那儿时，明说去问谁。",
      input_schema: {
        type: "object",
        properties: {
          title: { type: "string" },
          description: { type: "string" },
          acceptance: { type: "string" },
          assignee: { type: "string", description: "成员名字或 member_id；不写就是未指派" },
          depends_on: { type: "array", items: { type: "string" } },
          priority: { type: "integer" },
          writable_scope: { type: "array", items: { type: "string" }, description: "相对路径/glob，如 src、src/*.ts；空数组=只读快照；不写=整个项目" },
          max_attempts: { type: "integer" },
          task_kind: { type: "string", enum: ["work", "exploration"], description: "exploration 走轻门，但轻门也是门" },
          include_dirty_workspace: { type: "boolean", description: "把用户未提交的修改带进 worktree（默认不带，成员视野里没有它们，提示词会明说）" },
          acceptance_checks: {
            type: "array",
            description: "程序验收：{kind:'command',command:'pnpm test'} / {kind:'file_exists',path} / {kind:'artifact',path}",
            items: {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["command", "file_exists", "artifact"] },
                command: { type: "string" },
                path: { type: "string" },
                label: { type: "string" },
                timeout_seconds: { type: "integer" },
              },
              required: ["kind"],
            },
          },
        },
        required: ["title", "description"],
        additionalProperties: false,
      },
      budget: "required",
      handler: (ctx, args) => {
        const actor = actorOf(ctx);
        const assigneeRef = str(args, "assignee");
        const assignee = assigneeRef ? resolveMember(actor.team.id, assigneeRef) : null;
        if (!actor.isLead && assignee !== null && assignee.id !== actor.member.id) {
          throw forbidden(loc("成员只能给自己建任务或建未指派的", "Members can only create tasks for themselves or leave them unassigned"), loc("想让别人干就发消息给 lead 派", "To get someone else on it, message the lead to assign it"));
        }
        const checks: AcceptanceCheck[] = (Array.isArray(args["acceptance_checks"]) ? args["acceptance_checks"] : []).map((raw) => {
          const parsed = acceptanceCheckSchema.safeParse(raw);
          if (!parsed.success) throw invalid(`acceptance_checks 有一条不合法：${parsed.error.issues.map((i) => i.message).join("；")}`);
          return parsed.data;
        });
        const task = service().createTask(
          actor.team.id,
          {
            title: reqStr(args, "title"),
            description: reqStr(args, "description"),
            ...(str(args, "acceptance") ? { acceptance: str(args, "acceptance") } : {}),
            assignee_member_id: assignee?.id ?? null,
            ...(strList(args, "depends_on") ? { depends_on: strList(args, "depends_on") } : {}),
            ...(num(args, "priority") !== undefined ? { priority: num(args, "priority") } : {}),
            ...(Array.isArray(args["writable_scope"]) ? { writable_scope: strList(args, "writable_scope") ?? [] } : {}),
            ...(num(args, "max_attempts") !== undefined ? { max_attempts: num(args, "max_attempts") } : {}),
            ...(str(args, "task_kind") === "exploration" ? { task_kind: "exploration" as const } : {}),
            ...(args["include_dirty_workspace"] === true ? { include_dirty_workspace: true } : {}),
            ...(checks.length > 0 ? { acceptance_checks: checks } : {}),
          },
          { createdByMemberId: actor.member.id, checksSource: "model" },
        );
        return {
          task,
          ...(task.acceptance_commands_approved === false
            ? { note: "验收命令是这个项目没批过的新命令，已经进用户审批收件箱。批了任务自动开工，你批不了自己，也别跟用户说已经在跑了。" }
            : {}),
        };
      },
    },
    {
      name: "nexus_team.update_task",
      side_effect: true,
      description:
        "改任务：指派/认领、优先级、描述、依赖。running 的任务负责人和依赖冻结。成员只能认领未指派的或改自己的，改不了别人的。",
      input_schema: {
        type: "object",
        properties: {
          task_id: { type: "string" },
          assignee: { type: "string", description: "成员名字/id；空字符串=取消指派（只有 lead）" },
          title: { type: "string" },
          description: { type: "string" },
          acceptance: { type: "string" },
          priority: { type: "integer" },
          depends_on: { type: "array", items: { type: "string" } },
        },
        required: ["task_id"],
        additionalProperties: false,
      },
      budget: "required",
      handler: (ctx, args) => {
        const actor = actorOf(ctx);
        const taskId = reqStr(args, "task_id");
        const task = deps.store.getTeamTask(taskId);
        if (task === undefined || task.team_id !== actor.team.id) {
          throw new HttpError(ERROR_CODES.TEAM_TASK_NOT_FOUND, loc(`找不到任务 ${taskId}`, `Task ${taskId} not found`), loc("先 status 看名单", "Run status first to see the roster"));
        }
        const mine =
          task.assignee_member_id === actor.member.id ||
          (task.assignee_member_id === null && task.created_by_member_id === actor.member.id);
        const assigneeRaw = typeof args["assignee"] === "string" ? (args["assignee"] as string) : undefined;
        let assignee: string | null | undefined;
        if (assigneeRaw !== undefined) {
          assignee = assigneeRaw.trim() === "" ? null : resolveMember(actor.team.id, assigneeRaw).id;
        }
        if (!actor.isLead) {
          const claiming = task.assignee_member_id === null && assignee === actor.member.id;
          if (!mine && !claiming) throw forbidden(loc("这不是你的任务", "This isn't your task"), loc("只能认领未指派的，或改自己的", "You can only claim unassigned tasks or edit your own"));
          if (assignee !== undefined && assignee !== actor.member.id) {
            throw forbidden(loc("成员不能把任务指派给别人", "Members can't assign tasks to others"), loc("发消息给 lead", "Message the lead"));
          }
        }
        const patch: Record<string, unknown> = {};
        if (assignee !== undefined) patch["assignee_member_id"] = assignee;
        for (const key of ["title", "description", "acceptance"] as const) {
          const v = str(args, key);
          if (v !== undefined) patch[key] = v;
        }
        if (num(args, "priority") !== undefined) patch["priority"] = num(args, "priority");
        if (strList(args, "depends_on")) patch["depends_on"] = strList(args, "depends_on");
        if (Object.keys(patch).length === 0) throw invalid(loc("没给要改的字段", "No fields to change were given"));
        return { task: service().updateTask(actor.team.id, taskId, patch as never) };
      },
    },
    {
      name: "nexus_team.list_tasks",
      description: "任务板全貌。认领前、汇报前先看。",
      input_schema: { type: "object", properties: {}, additionalProperties: false },
      budget: "none",
      handler: (ctx) => {
        const actor = actorOf(ctx);
        return { tasks: deps.store.listTeamTasks(actor.team.id).map(taskView) };
      },
    },
    {
      name: "nexus_team.get_task",
      description: "一个任务的详情加 attempt 历史。接手别人的活或裁决前看它。",
      input_schema: {
        type: "object",
        properties: { task_id: { type: "string" } },
        required: ["task_id"],
        additionalProperties: false,
      },
      budget: "none",
      handler: (ctx, args) => {
        const actor = actorOf(ctx);
        const taskId = reqStr(args, "task_id");
        const task = deps.store.getTeamTask(taskId);
        if (task === undefined || task.team_id !== actor.team.id) {
          throw new HttpError(ERROR_CODES.TEAM_TASK_NOT_FOUND, loc(`找不到任务 ${taskId}`, `Task ${taskId} not found`), loc("先 list_tasks", "Run list_tasks first"));
        }
        return {
          task: taskView(task),
          attempts: service().listAttempts(actor.team.id, taskId),
          acceptance_runs: listAcceptanceRuns(deps.store, taskId).slice(-12),
          handoff: latestHandoff(deps.store, taskId),
          isolations: deps.store.listTaskIsolations(taskId).map((r) => ({
            id: r.id, mode: r.mode, status: r.status, branch: r.branch,
            commit_sha: r.commit_sha, merge_commit_sha: r.merge_commit_sha ?? null,
            changed_files: r.changed_files_json ? JSON.parse(r.changed_files_json) : [],
            conflict_files: JSON.parse(r.conflict_files_json),
            merge_error: r.merge_error,
          })),
        };
      },
    },
    {
      name: "nexus_team.list_members",
      description: "当前成员名单：名字、角色、执行器、状态。",
      input_schema: { type: "object", properties: {}, additionalProperties: false },
      budget: "none",
      handler: (ctx) => {
        const actor = actorOf(ctx);
        return {
          members: deps.store.listTeamMembers(actor.team.id).filter((m) => !m.removed_at).map(memberView),
          you: actor.member.id,
        };
      },
    },
    {
      name: "nexus_team.send_message",
      side_effect: true,
      description:
        "给团队成员发消息，这条消息就是讨论本身——你的普通回复文本不会转发给任何人。to 写成员名字/id 就是私信，broadcast=true 是广播（贵，慎用）。缺信息就直接问知道的人，包括 lead；被问就用这个工具回答提问者。没新信息就别发，礼貌性回音会烧讨论预算。对方在忙时消息排队，它空下来会被唤醒。",
      input_schema: {
        type: "object",
        properties: {
          body: { type: "string" },
          to: { type: "string", description: "收件人名字或 member_id" },
          broadcast: { type: "boolean" },
          in_reply_to_message_id: { type: "string" },
        },
        required: ["body"],
        additionalProperties: false,
      },
      budget: "required",
      handler: (ctx, args) => {
        const actor = actorOf(ctx);
        const broadcast = args["broadcast"] === true;
        const toRef = str(args, "to");
        if (!broadcast && toRef === undefined) throw invalid(loc("私信要写 to，广播要 broadcast=true", "A DM needs to; a broadcast needs broadcast=true"));
        const to = broadcast ? null : resolveMember(actor.team.id, toRef as string);
        const result = service().sendMessage(
          actor.team.id,
          {
            from_member_id: actor.member.id,
            kind: broadcast ? "broadcast" : "dm",
            ...(to ? { to_member_id: to.id } : {}),
            body: reqStr(args, "body"),
            // 同一轮同内容重发由重复检测拦；幂等键按轮次+内容哈希太脆，
            // 这里让 service 的重复检测管，键只给系统消息。
            ...(str(args, "in_reply_to_message_id")
              ? { in_reply_to_message_id: str(args, "in_reply_to_message_id") }
              : {}),
          },
          { fromTool: true },
        );
        return {
          sent: true,
          message_id: result.message.id,
          recipients: result.deliveries.map((d) => d.recipient_member_id),
          note: "已落库并排队投递。对方空下来会被唤醒，回复会作为新消息到你这儿，你不用轮询。",
        };
      },
    },
    {
      name: "nexus_team.wait_for_reply",
      description:
        "把你正在做的任务挂起等回复。先用 send_message 把问题发出去，再调这个——轮次结束任务不会被判成功，回复到了你会被唤醒继续。",
      input_schema: {
        type: "object",
        properties: {
          task_id: { type: "string" },
          waiting_for: { type: "string", description: "在等谁/等什么" },
        },
        required: ["task_id", "waiting_for"],
        additionalProperties: false,
      },
      budget: "none",
      handler: (ctx, args) => {
        const actor = actorOf(ctx);
        const taskId = reqStr(args, "task_id");
        const task = deps.store.getTeamTask(taskId);
        if (task === undefined || task.team_id !== actor.team.id) {
          throw new HttpError(ERROR_CODES.TEAM_TASK_NOT_FOUND, loc(`找不到任务 ${taskId}`, `Task ${taskId} not found`), null);
        }
        if (task.assignee_member_id !== actor.member.id) {
          // B67 真测：lead 等下游结果时把成员正在跑的任务挂成了 waiting。
          // lead 自己等消息不用挂别人的任务，终态通知会唤醒它。
          throw forbidden(loc("只能挂起指派给自己的任务", "You can only park tasks assigned to you"), loc("等成员结果就直接结束这一轮，终态通知会唤醒你", "If you're waiting on a member, just end this turn — the terminal notification will wake you"));
        }
        return {
          task: service().markTaskWaiting(actor.team.id, taskId, `等回复：${reqStr(args, "waiting_for")}`),
          note: "这轮可以收尾了。回复到了系统会唤醒你。",
        };
      },
    },
    {
      name: "nexus_team.submit_result",
      side_effect: true,
      description:
        "结构化交任务：摘要、证据、未决问题、给下游的下一步和约束。提交不等于完成——这一轮结束后程序会在隔离区真跑验收命令、核对变更范围，过了才合并并解锁下游，没过带着真输出打回来。交之前自己先跑一遍测试。别只在回复文本里说做完了。",
      input_schema: {
        type: "object",
        properties: {
          task_id: { type: "string" },
          summary: { type: "string" },
          details: { type: "string" },
          evidence: { type: "array", items: { type: "string" }, description: "测试结果、命令输出要点等" },
          artifacts: {
            type: "array",
            items: {
              type: "object",
              properties: { kind: { type: "string" }, ref: { type: "string" }, label: { type: "string" } },
              required: ["kind", "ref"],
            },
          },
          open_questions: { type: "array", items: { type: "string" } },
          next_steps: { type: "array", items: { type: "string" }, description: "给下游的下一步，进交接包" },
          constraints: { type: "array", items: { type: "string" }, description: "下游要守的约束，进交接包" },
        },
        required: ["task_id", "summary"],
        additionalProperties: false,
      },
      budget: "none",
      handler: (ctx, args) => {
        const actor = actorOf(ctx);
        const taskId = reqStr(args, "task_id");
        const task = deps.store.getTeamTask(taskId);
        if (task === undefined || task.team_id !== actor.team.id) {
          throw new HttpError(ERROR_CODES.TEAM_TASK_NOT_FOUND, loc(`找不到任务 ${taskId}`, `Task ${taskId} not found`), null);
        }
        if (!actor.isLead && task.assignee_member_id !== actor.member.id) {
          throw forbidden(loc("只能交自己的任务", "You can only hand in your own tasks"), loc("任务指派不对就找 lead", "If the assignment looks wrong, ask the lead"));
        }
        const details = str(args, "details");
        const evidence = strList(args, "evidence");
        const openQuestions = strList(args, "open_questions");
        return service().submitResult(actor.team.id, taskId, {
          summary: reqStr(args, "summary"),
          ...(details ? { details } : {}),
          ...(evidence ? { evidence } : {}),
          ...(Array.isArray(args["artifacts"]) ? { artifacts: args["artifacts"] as TeamArtifact[] } : {}),
          ...(openQuestions ? { open_questions: openQuestions } : {}),
          ...(strList(args, "next_steps") ? { next_steps: strList(args, "next_steps") as string[] } : {}),
          ...(strList(args, "constraints") ? { constraints: strList(args, "constraints") as string[] } : {}),
          submittedByMemberId: actor.member.id,
        });
      },
    },
    {
      name: "nexus_team.request_help",
      side_effect: true,
      description: "卡住了就喊人：默认找 lead，也可以指定成员。写清卡在哪、试过什么、需要什么决定。",
      input_schema: {
        type: "object",
        properties: {
          problem: { type: "string" },
          to: { type: "string" },
          task_id: { type: "string" },
        },
        required: ["problem"],
        additionalProperties: false,
      },
      budget: "required",
      handler: (ctx, args) => {
        const actor = actorOf(ctx);
        const toRef = str(args, "to");
        const to = toRef
          ? resolveMember(actor.team.id, toRef)
          : deps.store.getTeamMember(actor.team.lead_member_id ?? "");
        if (to === undefined || to.removed_at !== null || to.id === actor.member.id) {
          throw invalid(loc("找不到求助对象（你自己是 lead 的话直接问用户或指定成员）", "No one to ask for help (if you're the lead, ask the user or name a member)"));
        }
        const result = service().sendMessage(
          actor.team.id,
          {
            from_member_id: actor.member.id,
            kind: "dm",
            to_member_id: to.id,
            body: `求助${str(args, "task_id") ? `（task_id=${str(args, "task_id")}）` : ""}：${reqStr(args, "problem")}`,
          },
          { fromTool: true },
        );
        return { sent: true, message_id: result.message.id, to: to.name };
      },
    },
    {
      name: "nexus_team.adjudicate_task",
      side_effect: true,
      description:
        "lead 专用：裁决 review/failed 任务——retry 重试、reassign 改派、abandon 放弃、accept 接受 review 结果。attempt 历史保留。",
      input_schema: {
        type: "object",
        properties: {
          task_id: { type: "string" },
          action: { type: "string", enum: ["retry", "reassign", "abandon", "accept"] },
          assignee: { type: "string" },
          note: { type: "string" },
        },
        required: ["task_id", "action"],
        additionalProperties: false,
      },
      budget: "required",
      handler: (ctx, args) => {
        const actor = actorOf(ctx);
        leadOnly(actor, "裁决任务");
        const action = reqStr(args, "action") as "retry" | "reassign" | "abandon" | "accept";
        const assigneeRef = str(args, "assignee");
        return {
          task: service().adjudicateTask(actor.team.id, reqStr(args, "task_id"), {
            action,
            ...(assigneeRef ? { member_id: resolveMember(actor.team.id, assigneeRef).id } : {}),
            ...(str(args, "note") ? { note: str(args, "note") } : {}),
          }),
        };
      },
    },
    {
      name: "nexus_team.complete_team",
      side_effect: true,
      description:
        "lead 专用：团队收尾。还有任务没到终态会把清单退回来；确认不要了才 force。收尾前先汇总给用户。",
      input_schema: {
        type: "object",
        properties: {
          summary: { type: "string" },
          force: { type: "boolean" },
        },
        additionalProperties: false,
      },
      budget: "none",
      handler: (ctx, args) => {
        const actor = actorOf(ctx);
        leadOnly(actor, "收尾团队");
        return service().completeTeam(actor.team.id, {
          ...(str(args, "summary") ? { summary: str(args, "summary") } : {}),
          force: args["force"] === true,
        });
      },
    },
  ];

  return defs.map((d) => ({
    ...d,
    mcp_name: d.name.replaceAll(".", "_"),
    // 普通会话也要拿到全套：lead 在同一轮里建队再派活，清单是轮次
    // 开始时裁的。真授权在 handler 现查，审查员/内部连清单都没有。
    affiliations: ["normal", "team_member", "mission"] as const,
  }));
}

