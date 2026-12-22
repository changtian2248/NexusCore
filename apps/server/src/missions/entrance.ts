/**
* B11 使命入口 + B12 反馈入队。
*
* 入口不是一张大表单。用户给一句愿景，lead 会话本人真追问——目标、
* 成功指标、非目标、截止、范围、预算和周期、停止条件、哪些能自己
* 决定、哪些必须等他——问够了才交一份可编辑的契约草稿。还缺什么
* 是服务端按草稿算的，不信模型自报问够了。
*
* 接缝5：
* parent_session 和 lead_chat 的 lead 本人就是普通会话，kind 保持
* user_chat；derived 是用户显式选的独立 lead，mission_member 带
* 交接。确认 intake 时默认 lead 就是刚才谈契约那个会话本人。
*/
import { randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  loc,
  missionContractSchema,
  missionCreateBudgetSchema,
  missionFeedbackItemSchema,
  missionIntakeReplySchema,
  missionIntakeSchema,
  type ConfirmMissionIntakeBody,
  type CreateMissionBody,
  type CreateMissionFeedbackBody,
  type CreateMissionIntakeBody,
  type MissionContract,
  type MissionDetail,
  type MissionFeedbackItem,
  type MissionIntake,
  type MissionLeadSpec,
} from "@nexuscore/contracts";
import type { MissionIntakeRow, Store } from "../db.js";
import { HttpError } from "../errors.js";
import type { SessionRuntime } from "../runtime.js";
import type { MemoryService } from "../memory/service.js";
import type { TeamInstancePort, TeamService } from "../teams/service.js";
import { leadConfigOf, type AgentService } from "./agents.js";
import type { MissionBudgetService } from "./budget.js";
import { extractJsonValue } from "./executor.js";
import type { MissionService } from "./service.js";
import { assertNotSilentMock, awaitTurnText, createSessionFromSpec } from "./session-spec.js";


/** 还缺什么，服务端算。空数组是「没定」，不能读成「什么都行」。 */
export function intakeMissing(draft: MissionContract|null, budget: unknown): string[] {
  if(draft===null) return ["contract_draft"];
  const missing: string[]=[];
  if(draft.metrics.length===0) missing.push("metrics");
  if(draft.non_goals.length===0) missing.push("non_goals");
  if(draft.scope.length===0) missing.push("scope");
  if(draft.stop_conditions.length===0) missing.push("stop_conditions");
  if(draft.autonomous_decisions.length===0) missing.push("autonomous_decisions");
  if(draft.must_ask_user.length===0) missing.push("must_ask_user");
  if(budget===null||budget===undefined) missing.push("budget");
  return missing;
}

export interface MissionEntranceOptions {
  store: Store;
  runtime: SessionRuntime;
  missions: MissionService;
  budget: MissionBudgetService;
  agents: AgentService;
  teams: TeamService;
  instances?: TeamInstancePort;
  memory?: MemoryService;
  now?: () => string;
  newId?: () => string;
  turnTimeoutMs?: number;
}

export class MissionEntranceService {
  private readonly store: Store;
  private readonly runtime: SessionRuntime;
  private readonly missions: MissionService;
  private readonly budget: MissionBudgetService;
  private readonly agents: AgentService;
  private readonly teams: TeamService;
  private readonly instances: TeamInstancePort|null;
  private readonly memory: MemoryService|null;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly turnTimeoutMs: number;
  private readonly confirmingIntakes = new Set<string>();

  constructor(options: MissionEntranceOptions) {
    this.store=options.store;
    this.runtime=options.runtime;
    this.missions=options.missions;
    this.budget=options.budget;
    this.agents=options.agents;
    this.teams=options.teams;
    this.instances=options.instances??null;
    this.memory=options.memory??null;
    this.now=options.now??(() => new Date().toISOString());
    this.newId=options.newId??(() => randomUUID());
    this.turnTimeoutMs=options.turnTimeoutMs??600_000;
  }

  /**
  * 创建使命并真接线：草稿落库 → 按选择绑 lead（同一会话本人或新
  * 会话）→ 预算进池。绑失败时使命草稿留着、选择也留着，错误原样
  * 抛给用户修——不静默退回 mock，也不装建好了。
  */
  async createMission(body: CreateMissionBody, opts: { start?: boolean }={}): Promise<MissionDetail> {
    const detail=this.missions.createMission(body);
    const missionId=detail.mission.id;
    if(body.lead!==undefined) {
      const row=this.missions.requireMissionRow(missionId);
      await this.agents.bindLeadSpec(row, body.lead);
      // 团队现在就建：lead 行直指 lead 会话本人，成员上限和工作区
      // 从契约来。等到第一周期才建，用户在界面上什么都看不见。
      const fresh=this.missions.requireMissionRow(missionId);
      const lead=await this.agents.ensureLeadBinding(fresh);
      await this.agents.ensureMissionTeam(this.missions.requireMissionRow(missionId), lead);
    }
    if(body.budget!==undefined) {
      this.budget.patchConfig(missionId, {
        hard_limit_tokens: body.budget.hard_limit_tokens,
        period: body.budget.period,
      });
    }
    if(opts.start===true) this.missions.start(missionId, {});
    return this.missions.getDetail(missionId);
  }

  // ── intake：对话追问建契约 ─────────────────────────────────────────

  private intakeView(row: MissionIntakeRow): MissionIntake {
    const draft=row.draft_json? missionContractSchema.parse(JSON.parse(row.draft_json)):null;
    const budget=row.suggested_budget_json? missionCreateBudgetSchema.parse(JSON.parse(row.suggested_budget_json)):null;
    return missionIntakeSchema.parse({
      id: row.id,
      session_id: row.session_id,
      status: row.status,
      vision: row.vision,
      questions: JSON.parse(row.questions_json) as string[],
      draft,
      suggested_budget: budget,
      missing: intakeMissing(draft, budget),
      mission_id: row.mission_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
  }

  private requireIntake(id: string): MissionIntakeRow {
    const row=this.store.db.prepare("SELECT * FROM mission_intakes WHERE id =?").get(id) as
      |MissionIntakeRow
      |undefined;
    if(row===undefined) {
      throw new HttpError(ERROR_CODES.MISSION_NOT_FOUND, loc(`intake 不存在: ${id}`, `Intake doesn't exist: ${id}`), null);
    }
    return row;
  }

  getIntake(id: string): MissionIntake {
    return this.intakeView(this.requireIntake(id));
  }

  listIntakes(): MissionIntake[] {
    const rows=this.store.db
      .prepare("SELECT * FROM mission_intakes WHERE status IN ('collecting','ready') ORDER BY updated_at DESC LIMIT 50")
      .all() as unknown as MissionIntakeRow[];
    return rows.map((r) => this.intakeView(r));
  }

  async startIntake(body: CreateMissionIntakeBody): Promise<MissionIntake> {
    let sessionId: string;
    let leadConfig: Record<string, unknown>;
    if(body.session_id!==undefined) {
      const row=this.store.getSession(body.session_id);
      if(row===undefined) {
        throw new HttpError(ERROR_CODES.SESSION_NOT_FOUND, loc(`会话不存在: ${body.session_id}`, `Session doesn't exist: ${body.session_id}`), null);
      }
      if((row.kind??"user_chat")!=="user_chat") {
        throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc("只有普通会话能谈使命契约并当 lead 本人", "Only an ordinary session can negotiate a mission contract and be the lead itself"), null);
      }
      if(row.harness==="mock"&&body.rehearsal!==true) {
        const instanceId=this.instances?.instanceForSession(row.id)??undefined;
        assertNotSilentMock(this.instances, { harness_id: "mock", ...(instanceId!==undefined? { instance_id: instanceId }:{}), rehearsal: body.rehearsal }, "使命 intake", "The mission intake");
      }
      sessionId=row.id;
      leadConfig={ mode: "parent_session", session_id: row.id, rehearsal: body.rehearsal, ...(body.workspace_path!==undefined? { workspace_path: body.workspace_path }:{}) };
    } else {
      assertNotSilentMock(this.instances, body, "使命 intake", "The mission intake");
      const { session, instanceId }=await createSessionFromSpec(
        this.runtime,
        this.instances,
        body,
        "使命契约 · 讨论中",
        { kind: "user_chat" },
      );
      sessionId=session.id;
      leadConfig={
        mode: "lead_chat",
        session_id: session.id,
        rehearsal: body.rehearsal,
        ...(instanceId!==null? { instance_id: instanceId }:{}),
        harness_id: session.harness,
        model: session.model,
        ...(body.workspace_path!==undefined? { workspace_path: body.workspace_path }:{}),
      };
    }
    const ts=this.now();
    const id=this.newId();
    this.store.db
      .prepare(
        `INSERT INTO mission_intakes (id, session_id, status, vision, questions_json, draft_json, suggested_budget_json, mission_id, lead_config_json, created_at, updated_at)
VALUES (?,?, 'collecting',?, '[]', NULL, NULL, NULL,?,?,?)`,
      )
      .run(id, sessionId, body.vision, JSON.stringify({ ...leadConfig, timezone: body.timezone??null }), ts, ts);
    const timezone=body.timezone??"UTC";
    await this.intakeTurn(id, [
      "NEXUSCORE_MISSION_INTAKE_V1",
      "用户想建一个长期使命，只给了一句愿景。你就是之后带这个使命的 lead 本人，所以契约问清楚了受益的是你自己。",
      `愿景：${body.vision}`,
      `用户时区：${timezone}（wake_policy.timezone 就用它，不许写死 UTC 除非它本来就是）。`,
      "",
      "先追问，不要直接编一份契约糊弄。必须问清：目标到底是什么、成功用什么指标量（基线和目标值）、明确不做什么、截止时间、能动哪些东西（范围）、预算硬上限和周期、什么情况下该停或休眠、哪些事你可以自己决定、哪些必须等用户点头。愿景里已经说清的别重复问。一次问最要紧的几个，问题具体、好回答，带上你建议的默认值让用户能一句「就按建议」。",
      "预算建议要老实：token 硬上限和周期（daily/weekly/monthly/mission_total），说清大概能跑多少轮。不设硬上限就是无护栏，明说。",
      "",
      this.intakeFormat(),
    ].join("\n"));
    return this.getIntake(id);
  }

  private intakeFormat(): string {
    return [
      "这一轮只是谈契约：不要调用任何工具，不要读文件、跑命令或查工作区——需要知道什么就问用户。工具会触发审批把对话卡住，契约还没定，你也没有动手授权。",
      "## 输出要求",
      "可以先用自然语言跟用户聊几句，最后必须给一个 ```json 代码块：",
      '{ "questions": ["还要问的问题"], "draft": null 或完整契约, "suggested_budget": null 或 {"hard_limit_tokens": 数字或null, "period": "weekly"}}',
      '契约字段：title, purpose, objective, metrics[{name,baseline,target,unit}], deadline（ISO 或 null）, review_interval（null）, scope[], non_goals[], resource_refs[{kind,ref,access:"read|write"}]（不确定就给空数组，别给字符串）, wake_policy{mode:"agent_decides|interval|manual_only",min_cooldown_seconds（不许 0，除非用户明说手动）,interval_seconds,max_next_wake_days,timezone}, completion_policy{on_target:"maintain|expand_or_complete|complete",on_behind:"replan|request_budget|report",on_deadline:"report|request_extension"}, decision_authority:"strict_supervision|collaborative_delegation|autonomous_operation|free_evolution", behavior_tendency:"faithful_executor|independent_partner|critical_expert|creative_explorer", resource_strategy:"lean|frontier", stop_conditions[], autonomous_decisions[], must_ask_user[], max_team_members, allow_autonomous_rebind（默认 false）, fresh_eyes_every_cycles（数字或 null）。',
      "问够了就 questions 给空数组并交完整 draft；没问够 draft 可以先给半成品，questions 继续问。不要编造用户没说过的指标和预算——建议值可以给，但要让用户看得见那是建议。",
    ].join("\n");
  }

  async answerIntake(id: string, text: string): Promise<MissionIntake> {
    const row=this.requireIntake(id);
    if(row.status==="confirmed"||row.status==="abandoned") {
      throw new HttpError(ERROR_CODES.MISSION_INVALID_STATE, loc(`intake 已经 ${row.status}`, `The intake is already ${row.status}`), null);
    }
    await this.intakeTurn(id, [
      "NEXUSCORE_MISSION_INTAKE_V1",
      `用户回答：${text}`,
      "",
      "把回答并进契约。还缺关键项（指标/非目标/范围/停止条件/能自己决定什么/必须问什么/预算）就继续追问，问够了交完整 draft 并把 questions 清空。用户说「就按建议」就是接受你上一轮的建议值。",
      "",
      this.intakeFormat(),
    ].join("\n"));
    return this.getIntake(id);
  }

  private async intakeTurn(id: string, prompt: string): Promise<void> {
    const row=this.requireIntake(id);
    const posted=await this.runtime.postMessage(row.session_id, prompt, { entry: "interactive" });
    const outcome=await awaitTurnText(this.runtime, this.store, row.session_id, posted.turn_id, this.turnTimeoutMs);
    if(outcome.status!=="succeeded") {
      throw new HttpError(ERROR_CODES.HARNESS_EXEC_FAILED,
        loc(`intake 轮次 ${outcome.status}，草稿没更新`, `The intake turn ${outcome.status}; the draft wasn't updated`),
        loc("看会话里的错误，修好执行器再答一次；已有的草稿还在", "Check the error in the session, fix the executor, and answer again; the existing draft is still there"),
        { intake_id: id, session_id: row.session_id });
    }
    let reply: ReturnType<typeof missionIntakeReplySchema.parse>;
    // 真模型真撞过：resource_refs 写成字符串数组。常见形状先归一，
    // 实在不对再给模型一次照着校验错误改的机会，别一轮格式错就把
    // 整个 intake 判死（用户还得从头答）。
    const parseReply=(text: string) => {
      const raw=extractJsonValue(text) as Record<string, unknown>;
      const draft=raw?.["draft"] as Record<string, unknown>|null|undefined;
      if(draft&&Array.isArray(draft["resource_refs"])) {
        draft["resource_refs"]=draft["resource_refs"].map((r) =>
          typeof r==="string"? { kind: "path", ref: r, access: "read" }:r);
      }
      return missionIntakeReplySchema.parse(raw);
    };
    try {
      reply=parseReply(outcome.text);
    } catch(firstError) {
      const detail=firstError instanceof Error? firstError.message.slice(0, 800):String(firstError);
      const retry=await this.runtime.postMessage(row.session_id,
        `你上一轮的 JSON 没过校验：${detail}\n不要调用工具。只重交改好的 \`\`\`json 代码块，内容别变，只修格式。`, { entry: "interactive" });
      const retryOutcome=await awaitTurnText(this.runtime, this.store, row.session_id, retry.turn_id, this.turnTimeoutMs);
      try {
        if(retryOutcome.status!=="succeeded") throw firstError;
        reply=parseReply(retryOutcome.text);
      } catch(error) {
      throw new HttpError(ERROR_CODES.HARNESS_EXEC_FAILED,
        loc("模型没按格式交追问/草稿 JSON，这轮不落库", "The model didn't return the questions/draft JSON in format, so this turn wasn't stored"),
        loc("再答一次让它重交；会话里能看到它原话", "Answer again to have it resubmit; its raw reply is in the session"),
        { detail: error instanceof Error? error.message.slice(0, 500):String(error) });
      }
    }
    const latestRow=this.requireIntake(id);
    if(latestRow.status!=="collecting"&&latestRow.status!=="ready") return;
    const draft=reply.draft??(latestRow.draft_json? missionContractSchema.parse(JSON.parse(latestRow.draft_json)):null);
    const budget=reply.suggested_budget??(latestRow.suggested_budget_json? missionCreateBudgetSchema.parse(JSON.parse(latestRow.suggested_budget_json)):null);
    const missing=intakeMissing(draft, budget);
    this.store.db
      .prepare("UPDATE mission_intakes SET status =?, questions_json =?, draft_json =?, suggested_budget_json =?, updated_at =? WHERE id =? AND status IN ('collecting','ready')")
      .run(
        missing.length===0&&reply.questions.length===0? "ready":"collecting",
        JSON.stringify(reply.questions),
        draft===null? null:JSON.stringify(draft),
        budget===null? null:JSON.stringify(budget),
        this.now(),
        id,
      );
  }

  async confirmIntake(id: string, body: ConfirmMissionIntakeBody): Promise<MissionDetail> {
    if(this.confirmingIntakes.has(id)) {
      throw new HttpError(ERROR_CODES.MISSION_INVALID_STATE, loc("正在确认这份 intake，请勿重复提交", "This intake is already being confirmed; please wait"), null);
    }
    this.confirmingIntakes.add(id);
    try {
      const row=this.requireIntake(id);
      if(row.status==="confirmed"&&row.mission_id!==null) return this.missions.getDetail(row.mission_id);
      if(row.status==="abandoned") {
        throw new HttpError(ERROR_CODES.MISSION_INVALID_STATE, loc("intake 已放弃", "The intake was abandoned"), null);
      }
      const draft=row.draft_json? missionContractSchema.parse(JSON.parse(row.draft_json)):null;
      const contract=body.contract??draft;
      if(contract===null) {
        throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc("还没有契约草稿，确认不了", "There's no contract draft yet, so it can't be confirmed"),
          loc("继续回答追问，或者在确认时直接给完整 contract", "Keep answering the questions, or provide the full contract at confirmation"));
      }
      const suggested=row.suggested_budget_json? missionCreateBudgetSchema.parse(JSON.parse(row.suggested_budget_json)):null;
      const stored=(row.lead_config_json? JSON.parse(row.lead_config_json):{}) as Record<string, unknown>;
      delete stored["timezone"];
      // 默认 lead 就是谈契约这个会话本人（接缝5）。lead_chat 此时也
      // 走 parent_session 绑定——会话已经存在，绑的是它本人，不是再
      // 新开一个陌生人；mode 保留原选择给界面看。
      const lead: MissionLeadSpec=body.lead??{
        ...(stored as unknown as MissionLeadSpec),
        mode: (stored["mode"] as MissionLeadSpec["mode"])??"parent_session",
        session_id: row.session_id,
      };
      const bindLead: MissionLeadSpec=lead.mode==="lead_chat"&&lead.session_id!==undefined
        ? { ...lead, mode: "parent_session" }
        :lead;
      const detail=await this.createMission(
        {
          ...contract,
          lead: bindLead,
          ...((body.budget??suggested)!==null? { budget: (body.budget??suggested)! }:{}),
        },
        { start: body.start },
      );
      if(lead.mode==="lead_chat") {
        this.store.updateMission(detail.mission.id, { lead_mode: "lead_chat", updated_at: this.now() });
      }
      this.store.db
        .prepare("UPDATE mission_intakes SET status = 'confirmed', mission_id =?, updated_at =? WHERE id =? AND status IN ('collecting','ready')")
        .run(detail.mission.id, this.now(), id);
      return this.missions.getDetail(detail.mission.id);
    } finally {
      this.confirmingIntakes.delete(id);
    }
  }

  abandonIntake(id: string): MissionIntake {
    const row=this.requireIntake(id);
    if(row.status!=="confirmed") {
      this.store.db.prepare("UPDATE mission_intakes SET status = 'abandoned', updated_at =? WHERE id =?").run(this.now(), id);
    }
    return this.getIntake(id);
  }

  // ── 反馈：用户中途说话 + 手动投喂（MIS-17/22 最小版） ─────────────

  addFeedback(missionId: string, body: CreateMissionFeedbackBody): { feedback: MissionFeedbackItem; woken: boolean } {
    const mission=this.missions.requireMissionRow(missionId);
    if(mission.status==="archived"||mission.status==="completed") {
      throw new HttpError(ERROR_CODES.MISSION_INVALID_STATE, loc("使命已结束，反馈没处去", "The mission has ended, so feedback has nowhere to go"), null);
    }
    const ts=this.now();
    const id=this.newId();
    this.store.insertFeedbackItem({
      id,
      mission_id: missionId,
      source: body.source,
      external_id: null,
      dedupe_key: `feedback:${id}`,
      content: body.content,
      severity: null,
      status: "new",
      received_at: ts,
      created_at: ts,
      updated_at: ts,
      consumed_cycle_id: null,
      consumed_at: null,
    });
    this.missions.appendEvent(missionId, "feedback.received", { feedback_id: id, source: body.source });
    // 周期在跑时只入队：正在跑的轮次不打断，下一周期真读到。
    let woken=false;
    if(body.wake===true&&(mission.status==="ready"||mission.status==="sleeping")) {
      this.missions.wake(missionId, { reason: "feedback" });
      woken=true;
    }
    return { feedback: this.feedbackView(id), woken };
  }

  private feedbackView(id: string): MissionFeedbackItem {
    const row=this.store.getFeedbackItem(id)!;
    return missionFeedbackItemSchema.parse({
      id: row.id,
      mission_id: row.mission_id,
      source: row.source==="manual"? "manual":"user",
      content: row.content??"",
      status: row.status==="consumed"? "consumed":"new",
      consumed_cycle_id: row.consumed_cycle_id??null,
      created_at: row.created_at,
    });
  }

  listFeedback(missionId: string): MissionFeedbackItem[] {
    this.missions.requireMissionRow(missionId);
    return this.store.listFeedbackItems(missionId)
      .filter((r) => r.source==="user"||r.source==="manual")
      .map((r) => this.feedbackView(r.id));
  }

  // ── 换绑执行（审批批准后真换，B11-5） ─────────────────────────────

  /**
  * 换一个团队成员的绑定，身份保留。lead 走 agent 换绑（binding、
  * 团队父会话、老聊天还给用户都在那边）；成员新建会话带交接，
  * 成员行指新会话，未完成任务还是它的——不是换个人。
  */
  async executeRebind(teamId: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const missionId=this.teams.missionIdOfTeam(teamId);
    if(missionId===null) throw new Error("换绑审批的团队不是使命团队");
    const mission=this.missions.requireMissionRow(missionId);
    const memberId=String(payload["member_id"]??"");
    const member=this.store.getTeamMember(memberId);
    if(member===undefined||member.team_id!==teamId) throw new Error(`换绑目标成员不存在: ${memberId}`);
    const spec={
      ...(typeof payload["instance_id"]==="string"? { instance_id: payload["instance_id"] }:{}),
      harness_id: String(payload["harness_id"]??""),
      model: (payload["model"] as string|null|undefined)??null,
      effort: (payload["effort"] as string|null|undefined)??null,
      permission_mode: (payload["permission_mode"] as string|null|undefined)??null,
    };
    const reason=typeof payload["reason"]==="string"? payload["reason"]:"换绑";
    if(member.role==="lead"&&mission.lead_agent_id) {
      const changed=await this.agents.changeBinding(mission.lead_agent_id, {
        ...spec,
        workspace_path: mission.workspace_path??null,
        reason,
      } as never);
      return { member_id: memberId, session_id: changed.session.id, harness_id: changed.session.harness, model: changed.session.model };
    }
    const { session, instanceId }=await createSessionFromSpec(
      this.runtime,
      this.instances,
      { ...spec, workspace_path: member.workspace_path??mission.workspace_path??null },
      `使命成员 · ${member.name}`,
      { missionId, kind: "mission_member" },
    );
    this.store.updateSession(session.id, {
      pending_handoff: this.agents.buildHandoff(mission, member.name, reason),
    });
    this.store.updateTeamMember(memberId, {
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
      updated_at: this.now(),
    });
    this.teams.emitEvent(teamId, "member.updated", { member_id: memberId, rebound: true });
    return { member_id: memberId, session_id: session.id, harness_id: session.harness, model: session.model };
  }

  /**
   * B11 派生激活真干活：绑定、会话、入队、选中经验进交接。没选的
   * 经验一条不递；没有可用绑定明确报错，不再只改状态字段。
   */
  async activateDerived(agentId: string, body: Record<string, unknown>): Promise<{ agent: unknown; session_id: string; team_member_id: string }> {
    const agent=this.store.getAgent(agentId);
    if(agent===undefined) throw new HttpError(ERROR_CODES.AGENT_NOT_FOUND, loc(`Agent 不存在: ${agentId}`, `Agent doesn't exist: ${agentId}`), null);
    if(agent.status!=="suspended") {
      throw new HttpError(ERROR_CODES.MISSION_INVALID_STATE, loc(`仅 suspended 可激活，当前 ${agent.status}`, `Only suspended agents can activate; this one is ${agent.status}`), null);
    }
    if(!agent.mission_id) throw new HttpError(ERROR_CODES.MISSION_INVALID_STATE, loc("派生成员没关联使命", "The derived member isn't linked to a mission"), null);
    const mission=this.missions.requireMissionRow(agent.mission_id);
    const inheritance=this.store.listAgentInheritances({ targetAgentId: agentId })[0];
    const stored=inheritance?.binding_json? JSON.parse(inheritance.binding_json) as Record<string, unknown>:{};
    const leadDefaults=this.leadSpec(mission.id);
    const spec: Record<string, unknown>={ ...stored, ...Object.fromEntries(Object.entries(body).filter(([, v]) => v!==undefined)) };
    if(spec["harness_id"]===undefined&&spec["instance_id"]===undefined) {
      if(leadDefaults.instance_id) spec["instance_id"]=leadDefaults.instance_id;
      if(leadDefaults.harness_id) spec["harness_id"]=leadDefaults.harness_id;
      if(leadDefaults.model) spec["model"]=leadDefaults.model;
    }
    if((typeof spec["harness_id"]!=="string"||spec["harness_id"]==="")&&typeof spec["instance_id"]==="string"&&spec["instance_id"]!==""&&this.instances!==null) {
      spec["harness_id"]=this.instances.getInstance(spec["instance_id"]).harness;
    }
    if(typeof spec["harness_id"]!=="string"||spec["harness_id"]==="") {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("派生成员没有可用绑定，lead 也没可继承的执行器", "The derived member has no usable binding, and the lead has no executor to inherit"),
        loc("激活时给 instance_id/harness_id，或者先给使命选 lead", "Provide instance_id/harness_id at activation, or pick the mission lead first"));
    }
    // 团队必须真存在：lead 没绑时这里会明确报错，不建孤儿成员。
    const lead=await this.agents.ensureLeadBinding(mission);
    const { team }=await this.agents.ensureMissionTeam(this.missions.requireMissionRow(mission.id), lead);
    const member=await this.teams.addMember(team.id, {
      name: agent.name.slice(0, 40),
      harness_id: spec["harness_id"] as string,
      ...(typeof spec["instance_id"]==="string"? { instance_id: spec["instance_id"] }:{}),
      ...(typeof spec["model"]==="string"? { model: spec["model"] }:{}),
      ...(typeof spec["effort"]==="string"? { effort: spec["effort"] }:{}),
      ...(typeof spec["permission_mode"]==="string"? { permission_mode: spec["permission_mode"] }:{}),
    }, { bypassLimit: true });
    const selectedIds=inheritance? JSON.parse(inheritance.inherited_entry_ids_json) as string[]:[];
    const entries=selectedIds.map((id) =>
      this.memory?.store.getMemoryEntry(id),
    ).filter((e) => e!==undefined);
    this.store.updateSession(member.session_id, {
      pending_handoff: [
        `你是派生成员「${agent.name}」，刚激活并加入使命团队。用户只选中了下面 ${entries.length} 条经验给你，没选的你没有，也别假装记得源成员的其它历史。`,
        ...entries.map((e) => `## ${e.title}\n${e.summary}\n${e.body_md.slice(0, 2000)}`),
        `使命契约：${mission.contract_json}`,
      ].join("\n\n"),
    });
    const ts=this.now();
    const bindingId=this.newId();
    this.store.insertAgentBinding({
      id: bindingId, agent_id: agentId, mission_id: mission.id,
      harness_id: member.harness_id, model: member.model, effort: member.effort,
      permission_mode: member.permission_mode, harness_slot: member.harness_slot,
      harness_profile: member.harness_profile, session_id: member.session_id,
      status: "active", created_at: ts, retired_at: null,
    });
    this.store.updateAgent(agentId, { status: "active", current_binding_id: bindingId, updated_at: ts });
    return { agent: this.agents.getAgentDetail(agentId).agent, session_id: member.session_id, team_member_id: member.id };
  }

  /** lead 的实例/执行器规格（新成员和派生默认继承它，才有凭据可用）。 */
  leadSpec(missionId: string): { instance_id?: string; harness_id?: string; model?: string|null; rehearsal: boolean } {
    const mission=this.missions.requireMissionRow(missionId);
    const config=leadConfigOf(mission);
    const leadMember=mission.team_id
      ? this.store.listTeamMembers(mission.team_id).find((m) => m.role==="lead")
      :undefined;
    return {
      ...((config?.instance_id??leadMember?.instance_id)? { instance_id: (config?.instance_id??leadMember?.instance_id)! }:{}),
      ...((config?.harness_id??leadMember?.harness_id)? { harness_id: (config?.harness_id??leadMember?.harness_id)! }:{}),
      model: config?.model??leadMember?.model??null,
      rehearsal: config?.rehearsal===true,
    };
  }
}
