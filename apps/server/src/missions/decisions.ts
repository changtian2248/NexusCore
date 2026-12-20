// CT2 决策中心（CT2-BE-02）：决策请求 / 列表 / 回复（版本、过期、防重放）。
// 规格：docs/CT2_SPEC.md §3；策略判定入口 evaluateForMission 见 §2。
import { randomUUID } from "node:crypto";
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
      options_json: JSON.stringify(body.options),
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
    this.store.insertDecision(row);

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
    // 过期检查（T05：过期批准不可重放）。
    if (row.expires_at !== null && Date.parse(ts) >= Date.parse(row.expires_at)) {
      this.store.updateDecision(row.id, { status: "expired", updated_at: ts });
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
