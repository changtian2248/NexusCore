// CT6-BE-03：自我改进提案服务（docs/CT_DESIGN.md §12、D-035）。
// 四层（skill / workflow / plugin / system）仅记录提案与人工审批结果；
// 绝不自动应用提案内容/修改文件/重启运行时/扩大权限，供后续受控实施与审计。
import { randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  createImprovementProposalBodySchema,
  improvementProposalListQuerySchema,
  improvementProposalSchema,
  respondImprovementProposalBodySchema,
  type CreateImprovementProposalBody,
  type ImprovementProposal,
  type ImprovementProposalListQuery,
  type RespondImprovementProposalBody,
} from "@nexuscore/contracts";
import type { ImprovementProposalRow, Store } from "../db.js";
import { HttpError } from "../errors.js";
import { loc } from "@nexuscore/contracts";

/** ImprovementProposalService 构造选项。 */
export interface ImprovementProposalServiceOptions {
  store: Store;
  now?: () => string;
  newId?: () => string;
}

export class ImprovementProposalService {
  private readonly store: Store;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(options: ImprovementProposalServiceOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
  }

  /** 创建改进提案（status=pending_approval，未审批前不产生任何应用副作用）。 */
  create(rawBody: CreateImprovementProposalBody): ImprovementProposal {
    const body = createImprovementProposalBodySchema.parse(rawBody);
    if (body.mission_id !== undefined && body.mission_id !== null) {
      const mission = this.store.getMission(body.mission_id);
      if (mission === undefined) {
        throw new HttpError(ERROR_CODES.MISSION_NOT_FOUND, loc(`使命不存在: ${body.mission_id}`, `Mission doesn't exist: ${body.mission_id}`), null);
      }
    }
    if (body.agent_id !== undefined && body.agent_id !== null) {
      const agent = this.store.getAgent(body.agent_id);
      if (agent === undefined) {
        throw new HttpError(ERROR_CODES.AGENT_NOT_FOUND, loc(`Agent 不存在: ${body.agent_id}`, `Agent doesn't exist: ${body.agent_id}`), null);
      }
    }

    const ts = this.now();
    const row: ImprovementProposalRow = {
      id: this.newId(),
      mission_id: body.mission_id ?? null,
      agent_id: body.agent_id ?? null,
      layer: body.layer,
      title: body.title,
      rationale: body.rationale,
      proposal_json: JSON.stringify(body.proposal),
      status: "pending_approval",
      reviewed_by: null,
      reviewed_at: null,
      review_note: null,
      created_at: ts,
      updated_at: ts,
    };
    this.store.insertImprovementProposal(row);
    const latest = this.store.getImprovementProposal(row.id) ?? row;
    return this.view(latest);
  }

  /** 列表：created_at DESC, id DESC；按 status / mission_id / layer 过滤，limit 1..200。 */
  list(rawQuery: ImprovementProposalListQuery): ImprovementProposal[] {
    const query = improvementProposalListQuerySchema.parse(rawQuery);
    const filter: { status?: string; missionId?: string; layer?: string; limit?: number } = {
      limit: query.limit,
    };
    if (query.status !== undefined) filter.status = query.status;
    if (query.mission_id !== undefined) filter.missionId = query.mission_id;
    if (query.layer !== undefined) filter.layer = query.layer;
    return this.store.listImprovementProposals(filter).map((row) => this.view(row));
  }

  /**
   * 人工审批：pending_approval → approved / rejected；仅记录审批结果，不应用提案内容。
   * 不存在 → 404 IMPROVEMENT_PROPOSAL_NOT_FOUND；已处理 → 409 MISSION_INVALID_STATE。
   */
  respond(id: string, rawBody: RespondImprovementProposalBody): ImprovementProposal {
    const body = respondImprovementProposalBodySchema.parse(rawBody);
    const row = this.store.getImprovementProposal(id);
    if (row === undefined) {
      throw new HttpError(
        ERROR_CODES.IMPROVEMENT_PROPOSAL_NOT_FOUND,
        loc(`改进提案不存在: ${id}`, `Improvement proposal doesn't exist: ${id}`),
        loc("检查提案 id", "Check the proposal id"),
      );
    }
    if (row.status !== "pending_approval") {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        loc("提案已处理，不能重复审批", "The proposal has already been handled and can't be reviewed again"),
        loc(`当前状态 ${row.status}`, `Current status: ${row.status}`),
      );
    }
    const ts = this.now();
    this.store.updateImprovementProposal(id, {
      status: body.decision === "approve" ? "approved" : "rejected",
      reviewed_by: "owner",
      reviewed_at: ts,
      review_note: body.note ?? null,
      updated_at: ts,
    });
    const latest = this.store.getImprovementProposal(id) ?? row;
    return this.view(latest);
  }

  /** 行 → 契约视图：proposal_json 解析失败按空对象处理。 */
  view(row: ImprovementProposalRow): ImprovementProposal {
    let proposal: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.proposal_json);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        proposal = parsed as Record<string, unknown>;
      }
    } catch {
      proposal = {};
    }
    return improvementProposalSchema.parse({
      id: row.id,
      mission_id: row.mission_id ?? null,
      agent_id: row.agent_id ?? null,
      layer: row.layer,
      title: row.title,
      rationale: row.rationale,
      proposal,
      status: row.status,
      reviewed_by: row.reviewed_by ?? null,
      reviewed_at: row.reviewed_at ?? null,
      review_note: row.review_note ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
  }
}
