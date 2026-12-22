// CT2 决策中心（CT2-BE-02）：决策请求 / 列表 / 回复（版本、过期、防重放）。
// 规格：docs/CT2_SPEC.md §3；策略判定入口 evaluateForMission 见 §2。
import { createHash, randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  decisionResponseSchema,
  decisionSchema,
  type CreateDecisionBody,
  type Decision,
  type DecisionRespondBody,
  type DecisionResponse,
  type DecisionStatus,
  type PolicyEvaluationRequest,
  type PolicyVerdict,
} from "@nexuscore/contracts";
import type { DecisionResponseRow, DecisionRow, Store } from "../db.js";
import { HttpError } from "../errors.js";
import { actorLabel, type Actor } from "../identity.js";
import type { MissionService } from "./service.js";
import { evaluatePolicy, latestPolicyConfig } from "./policy.js";
import { loc } from "@nexuscore/contracts";

/** DecisionService 构造参数。 */
export interface DecisionWiringOptions {
  store: Store;
  service: MissionService;
  now?: (() => string) | undefined;
  newId?: (() => string) | undefined;
  onDecisionResolved?:
    | ((decision: Decision, response: DecisionResponse, row: DecisionRow, body: DecisionRespondBody) => void)
    | undefined;
}

function parseJson(raw: string): unknown {
  return JSON.parse(raw) as unknown;
}

/** 决策行 → 视图（options_json / risks_json 解析后过 schema）。 */
export function decisionView(row: DecisionRow): Decision {
  return decisionSchema.parse({
    id: row.id,
    mission_id: row.mission_id,
    cycle_id: row.cycle_id,
    kind: row.kind,
    version: row.version,
    title: row.title,
    status: row.status,
    background: row.background,
    why_now: row.why_now,
    options: parseJson(row.options_json),
    recommended_option_id: row.recommended_option_id,
    risks: parseJson(row.risks_json),
    reversibility: row.reversibility,
    cost_impact_tokens: row.cost_impact_tokens,
    requested_by_agent_id: row.requested_by_agent_id,
    expires_at: row.expires_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    resolved_at: row.resolved_at,
  });
}

/** 决策回复行 → 视图。 */
export function decisionResponseView(row: DecisionResponseRow): DecisionResponse {
  return decisionResponseSchema.parse({
    id: row.id,
    decision_id: row.decision_id,
    response: row.response,
    option_id: row.option_id,
    conditions: row.conditions,
    responded_by: row.responded_by,
    created_at: row.created_at,
  });
}

/** 回复 → 目标状态映射。 */
const RESPONSE_STATUS: Record<DecisionRespondBody["response"], DecisionStatus> = {
  approve: "approved",
  reject: "rejected",
  defer: "deferred",
  request_more_info: "pending",
  modify: "pending",
};

/** 落终态（带 resolved_at）的状态。 */
const RESOLVED_STATUSES: readonly string[] = ["approved", "rejected", "deferred"];

export class DecisionService {
  private readonly store: Store;
  private readonly service: MissionService;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly onDecisionResolved?: DecisionWiringOptions["onDecisionResolved"];

  constructor(options: DecisionWiringOptions) {
    this.store = options.store;
    this.service = options.service;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
    if (options.onDecisionResolved !== undefined) {
      this.onDecisionResolved = options.onDecisionResolved;
    }
  }

  // ── 策略判定（§2 路由入口） ─────────────────────────────────────────

  /** 读取最新策略配置并判定；deny 时写 policy.denied 审计事件。 */
  evaluateForMission(missionId: string, request: PolicyEvaluationRequest): PolicyVerdict {
    const mission = this.service.requireMissionRow(missionId);
    const config = latestPolicyConfig(this.store, mission);
    const verdict = evaluatePolicy(missionId, config, request);
    if (verdict.decision === "deny") {
      this.service.appendEvent(missionId, "policy.denied", { verdict, request });
    }
    return verdict;
  }

  // ── 决策 ────────────────────────────────────────────────────────────

  createDecision(missionId: string, body: CreateDecisionBody): Decision {
    const mission = this.service.requireMissionRow(missionId);
    if (mission.status === "archived" || mission.status === "completed") {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        loc(`使命当前状态 ${mission.status} 不允许创建决策`, `The mission's current status ${mission.status} doesn't allow creating decisions`),
        loc("使命归档或完成后不再接受新的决策请求", "Once a mission is archived or completed, it no longer accepts new decision requests"),
      );
    }

    // B10 复议门：同一件事被拒绝过，没新证据不许换个 id 再提一遍。
    const rejected = this.store.listDecisions(missionId, { status: "rejected" })
      .find((d) => d.title.trim() === body.title.trim());
    // 增额除外：额度是周期性的，拒了这周下周还能正当再申请。
    if (rejected && body.kind !== "budget_increase" && !body.new_evidence?.trim()) {
      throw new HttpError(ERROR_CODES.DECISION_INVALID_STATE,
        loc(`「${body.title}」已经被用户拒绝过了`, `“${body.title}” was already rejected by the user`),
        loc("复议要附 new_evidence（拒绝之后出现的新事实）；没有就别再提", "A reconsideration needs new_evidence — facts that appeared after the rejection. Without them, don't raise it again"),
        { rejected_decision_id: rejected.id });
    }
    // B10：备选方案强制含「不做」。模型没给，服务端补上——用户永远
    // 有不做的选项，不是被推荐方案牵着走。
    const options = [...body.options];
    if (body.kind !== "budget_increase" && !options.some((o) => o.id === "do_nothing")) {
      options.push({ id: "do_nothing", label: "不做", description: "维持现状，这件事先放着；使命继续其它工作。", estimated_impact: null });
    }
    const id = this.newId();
    const ts = this.now();
    const row: DecisionRow = {
      id,
      mission_id: missionId,
      cycle_id: null,
      kind: body.kind,
      version: 1,
      title: body.title,
      status: "pending",
      background: body.background,
      why_now: body.why_now,
      options_json: JSON.stringify(options),
      recommended_option_id: body.recommended_option_id ?? null,
      risks_json: JSON.stringify(body.risks),
      reversibility: body.reversibility,
      cost_impact_tokens: body.cost_impact_tokens ?? null,
      requested_by_agent_id: body.requested_by_agent_id ?? null,
      expires_at: body.expires_at ?? null,
      created_at: ts,
      updated_at: ts,
      resolved_at: null,
    };
    this.store.transaction(() => {
      this.store.insertDecision(row);
      // B10 一个收件箱：使命决策和增额申请同 id 镜像进 approval_items，
      // 和工具审批、团队超授权、MCP 启用排一个队。decisions 表仍是
      // 状态机和回流的事实源，收件箱决定会真调 respondDecision。
      const detail = { decision_id: id, kind: body.kind, title: body.title, background: body.background,
        why_now: body.why_now, options, recommended_option_id: body.recommended_option_id ?? null,
        risks: body.risks, reversibility: body.reversibility, cost_impact_tokens: body.cost_impact_tokens ?? null,
        requested_by: body.requested_by_agent_id ?? null, dependent_task_ids: body.dependent_task_ids ?? [],
        new_evidence: body.new_evidence ?? null };
      this.store.db.prepare(
        `INSERT OR IGNORE INTO approval_items (id,kind,status,session_id,turn_id,harness,instance_id,mission_id,
         action_kind,tool_name,summary,detail_json,action_hash,scope_key,risk,supports_modify,version,created_at,
         expires_at,decided_at,decision,decided_by,decision_reason,consumed_at)
         VALUES (?,?, 'pending',NULL,NULL,NULL,NULL,?,'other',NULL,?,?,?,NULL,?,1,1,?,?,NULL,NULL,NULL,NULL,NULL)`,
      ).run(id, body.kind === "budget_increase" ? "budget_increase" : "mission_decision", missionId,
        body.title, JSON.stringify(detail),
        createHash("sha256").update(JSON.stringify(detail)).digest("hex"),
        body.reversibility === "irreversible" ? "high" : "medium",
        ts, body.expires_at ?? new Date(Date.parse(ts) + 30 * 86_400_000).toISOString());
    });

    const latest = this.requireRow(row.id);
    const view = decisionView(latest);
    this.service.appendEvent(missionId, "decision.requested", { decision: view });
    return view;
  }

  listDecisions(missionId: string, query?: { status?: DecisionStatus | undefined }): Decision[] {
    this.service.requireMissionRow(missionId);
    const rows = this.store.listDecisions(
      missionId,
      query?.status !== undefined ? { status: query.status } : undefined,
    );
    return rows.map((row) => decisionView(row));
  }

  getDecision(missionId: string, decisionId: string): Decision {
    const row = this.requireRow(decisionId);
    if (row.mission_id !== missionId) {
      throw new HttpError(
        ERROR_CODES.DECISION_NOT_FOUND,
        loc(`决策不存在: ${decisionId}`, `Decision doesn't exist: ${decisionId}`),
        loc("确认 mission_id 与 decisionId 属于同一使命", "Confirm that mission_id and decisionId belong to the same mission"),
      );
    }
    return decisionView(row);
  }

  respondDecision(
    missionId: string,
    decisionId: string,
    body: DecisionRespondBody,
    actor: Actor,
  ): { decision: Decision } {
    // C1：审批是用户的事。Agent/会话身份直接拒——超预算不能自己批自己，
    // 这条在服务层也守，不只靠路由把会话凭据挡在门外。
    if (actor.kind !== "owner") {
      throw new HttpError(
        ERROR_CODES.AUTH_FORBIDDEN,
        loc("只有用户本人能回应决策", "Only you can answer a decision"),
        loc("会话/Agent 身份不能批准、拒绝或推迟决策，包括自己的预算增额申请", "Session and agent identities can't approve, reject, or defer decisions, including their own budget top-up requests"),
        { actor: actorLabel(actor) },
      );
    }
    const row = this.requireRow(decisionId);
    if (row.mission_id !== missionId) {
      throw new HttpError(
        ERROR_CODES.DECISION_NOT_FOUND,
        loc(`决策不存在: ${decisionId}`, `Decision doesn't exist: ${decisionId}`),
        loc("确认 mission_id 与 decisionId 属于同一使命", "Confirm that mission_id and decisionId belong to the same mission"),
      );
    }
    if (row.status !== "pending") {
      throw new HttpError(
        ERROR_CODES.DECISION_INVALID_STATE,
        loc(`决策当前状态 ${row.status} 不允许回复`, `The decision's current status ${row.status} doesn't allow a reply`),
        loc("只有 pending 状态的决策可以回复", "Only a decision in pending status can get a reply"),
      );
    }

    const ts = this.now();
    // 过期检查（T05：过期批准不可重放）。同步把收件箱镜像置为 expired。
    if (row.expires_at !== null && Date.parse(ts) >= Date.parse(row.expires_at)) {
      this.store.transaction(() => {
        this.store.updateDecision(row.id, { status: "expired", updated_at: ts });
        this.store.db
          .prepare("UPDATE approval_items SET status='expired', decided_by='timeout', decision_reason='决策已过期', decided_at=?, consumed_at=? WHERE id=? AND status='pending'")
          .run(ts, ts, row.id);
      });
      throw new HttpError(
        ERROR_CODES.DECISION_EXPIRED,
        loc("决策已过期", "The decision has expired"),
        loc("重新提交新的决策请求", "Submit a new decision request"),
      );
    }

    if (body.base_version !== undefined && body.base_version !== row.version) {
      throw new HttpError(
        ERROR_CODES.DECISION_INVALID_STATE,
        loc(`决策版本已变化：base_version=${body.base_version}，当前版本=${row.version}`, `Decision version changed: base_version=${body.base_version}, current version=${row.version}`),
        loc("先 GET 决策取最新 version 再提交", "GET the decision for its latest version first, then submit"),
      );
    }

    const newStatus = RESPONSE_STATUS[body.response];
    const bump = body.response === "request_more_info" || body.response === "modify";
    const newVersion = bump ? row.version + 1 : row.version;
    const resolved = RESOLVED_STATUSES.includes(newStatus) ? ts : null;

    const responseRow: DecisionResponseRow = {
      id: this.newId(),
      decision_id: row.id,
      response: body.response,
      option_id: body.option_id ?? null,
      conditions: body.conditions ?? null,
      responded_by: actorLabel(actor),
      created_at: ts,
    };
    this.store.insertDecisionResponse(responseRow);

    this.store.updateDecision(row.id, {
      status: newStatus,
      version: newVersion,
      updated_at: ts,
      resolved_at: resolved,
    });

    const latest = this.requireRow(row.id);
    const decision = decisionView(latest);
    const response = decisionResponseView(responseRow);
    this.service.appendEvent(missionId, "decision.responded", { decision, response });

    // B10：收件箱镜像同步。modify/request_more_info 还是 pending，
    // 但版本号涨了——旧哈希批不了新版本。
    this.store.db.prepare(
      "UPDATE approval_items SET status=?, decision=?, decided_by='user', decision_reason=?, decided_at=?, version=?, consumed_at=? WHERE id=?",
    ).run(newStatus === "approved" ? "approved" : newStatus === "rejected" || newStatus === "deferred" ? "denied" : "pending",
      body.response, body.conditions ?? null, ts, newVersion,
      RESOLVED_STATUSES.includes(newStatus) ? ts : null, row.id);
    // B10-3：修改条件/要求论证真产生新方案流程，不只版本号 +1。
    // 条件进反馈队列并触发一周期，lead 必须按条件重出方案或论证。
    if (bump) {
      const feedbackId = this.newId();
      this.store.insertFeedbackItem({
        id: feedbackId, mission_id: missionId, source: "user", external_id: null,
        dedupe_key: `decision-revision:${responseRow.id}`,
        content: `${body.response === "modify" ? `决策「${row.title}」要按条件重出方案` : `决策「${row.title}」需要进一步论证`}。条件/要求：${body.conditions ?? "（没写具体条件，先把方案补全）"}。原决策还 pending（版本 ${newVersion}），别当它批了；下一周期要么按条件给新方案，要么说明为什么做不到。`,
        severity: null, status: "new", received_at: ts, created_at: ts, updated_at: ts,
        consumed_cycle_id: null, consumed_at: null,
      });
      const dedupe = `decision-revision:${responseRow.id}`;
      if (this.store.findTriggerEventByDedupe(missionId, dedupe) === undefined) {
        this.store.insertTriggerEvent({ id: this.newId(), mission_id: missionId, kind: "approval",
          source: "decision.revision", dedupe_key: dedupe,
          payload_json: JSON.stringify({ decision_id: row.id, response: body.response, conditions: body.conditions ?? null }),
          status: "pending", cycle_id: null, received_at: ts, processed_at: null });
      }
      const m2 = this.store.getMission(missionId);
      if (m2?.status === "waiting_approval" || m2?.status === "sleeping") {
        this.store.updateMission(missionId, { status: "ready", updated_at: ts });
      }
    }
    if (newStatus === "approved" && this.onDecisionResolved !== undefined) {
      this.onDecisionResolved(decision, response, latest, body);
    }

    // B12 回流的一半（B10 的收件箱归那包）：决定不能只落库就完事。
    // 使命正等审批时，任何回复（批准/拒绝/条件/修改）都发一条
    // approval 触发并把使命拉回 ready——契约里这个触发类型一直有，
    // 以前全仓没人发，用户批完使命还躺着。决定全文和条件由周期
    // 输入递给 lead，不靠这条触发带正文。
    const mission = this.store.getMission(missionId);
    if (mission !== undefined && mission.status === "waiting_approval") {
      const dedupeKey = `approval:${responseRow.id}`;
      if (this.store.findTriggerEventByDedupe(missionId, dedupeKey) === undefined) {
        this.store.insertTriggerEvent({
          id: this.newId(),
          mission_id: missionId,
          kind: "approval",
          source: "decision.responded",
          dedupe_key: dedupeKey,
          payload_json: JSON.stringify({
            decision_id: row.id,
            response: body.response,
            option_id: body.option_id ?? null,
            conditions: body.conditions ?? null,
          }),
          status: "pending",
          cycle_id: null,
          received_at: ts,
          processed_at: null,
        });
      }
      this.store.updateMission(missionId, { status: "ready", updated_at: ts });
    }

    return { decision };
  }

  // ── 内部 ────────────────────────────────────────────────────────────

  private requireRow(decisionId: string): DecisionRow {
    const row = this.store.getDecision(decisionId);
    if (row === undefined) {
      throw new HttpError(
        ERROR_CODES.DECISION_NOT_FOUND,
        loc(`决策不存在: ${decisionId}`, `Decision doesn't exist: ${decisionId}`),
        loc("确认 decisionId 是否正确", "Confirm the decisionId is right"),
      );
    }
    return row;
  }
}
