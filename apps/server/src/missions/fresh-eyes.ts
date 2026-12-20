/**
 * CT3 Fresh-Eyes 零记忆独立审查（CT3_SPEC §7）。
 *
 * - `prepareReview`：创建临时审查员 agent（memory_scope = "none"）+ 全新会话（harness_session_id = null，
 *   不 resume、不注入历史/记忆）+ review_runs 记录（isolation 标注），并返回零记忆注入清单。
 * - `recordReport`：报告先落盘 DB（findings + review_run completed），再由主 Agent 审核；CT3 不自动写入记忆。
 */
import { randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  disposeReviewFindingBodySchema,
  disposeReviewFindingResponseSchema,
  freshEyesRunBodySchema,
  freshEyesRunResponseSchema,
  reviewFindingSchema,
  reviewReportBodySchema,
  reviewReportResponseSchema,
  reviewRunSchema,
  type DisposeReviewFindingBody,
  type DisposeReviewFindingResponse,
  type FreshEyesRunBody,
  type FreshEyesRunResponse,
  type NxmEntry,
  type ReviewFinding,
  type ReviewIsolation,
  type ReviewReportBody,
  type ReviewReportResponse,
  type ReviewRun,
} from "@nexuscore/contracts";
import type { AgentRow, ReviewFindingRow, ReviewRunRow, Store } from "../db.js";
import { HttpError } from "../errors.js";
import { buildInjection } from "../memory/injection.js";
import type { MemoryService } from "../memory/service.js";
import type { MissionService } from "./service.js";
import type { SessionRuntime } from "../runtime.js";
import { loc } from "@nexuscore/contracts";

/** 可注入的时钟 / id 生成器（测试用）。 */
export type FreshEyesWiringOptions = {
  now?: () => string;
  newId?: () => string;
};

/** 构造参数。 */
export interface FreshEyesWiring extends FreshEyesWiringOptions {
  store: Store;
  runtime: SessionRuntime;
  missions: MissionService;
  memory: MemoryService;
}

/** 隔离声明（CT3 首版：原生自动记忆/项目指令隔离按 NM0 矩阵逐家实测后再更新标注）。 */
const ISOLATION: ReviewIsolation = {
  fresh_session: true,
  memory_injection: "none",
  history_passed: false,
  resume_disabled: true,
  harness_auto_memory: "unknown",
  project_instructions: "unknown",
  degradation_labels: ["isolation_unverified", "native_memory_disable_pending"],
  notes: "CT3：未注入历史/记忆；原生自动记忆/项目指令隔离按 NM0 矩阵逐家实测后更新标注",
};

export class FreshEyesService {
  private readonly store: Store;
  private readonly runtime: SessionRuntime;
  private readonly missions: MissionService;
  private readonly memory: MemoryService;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(wiring: FreshEyesWiring) {
    this.store = wiring.store;
    this.runtime = wiring.runtime;
    this.missions = wiring.missions;
    this.memory = wiring.memory;
    this.now = wiring.now ?? (() => new Date().toISOString());
    this.newId = wiring.newId ?? (() => randomUUID());
  }

  /** review_runs 行 → 契约视图。 */
  private reviewRunView(row: ReviewRunRow): ReviewRun {
    return reviewRunSchema.parse({
      id: row.id,
      mission_id: row.mission_id,
      cycle_id: row.cycle_id ?? null,
      reviewer_agent_id: row.reviewer_agent_id ?? null,
      reviewer_session_id: row.reviewer_session_id ?? null,
      harness_id: row.harness_id,
      model: row.model ?? null,
      status: row.status,
      isolation: JSON.parse(row.isolation_json),
      report_artifact_id: row.report_artifact_id ?? null,
      report_summary: row.report_summary ?? null,
      started_at: row.started_at ?? null,
      ended_at: row.ended_at ?? null,
      created_at: row.created_at,
    });
  }

  private latest(reviewRunId: string, fallback: ReviewRunRow): ReviewRunRow {
    return this.store.getReviewRun(reviewRunId) ?? fallback;
  }

  /** review_findings 行 → 契约视图（confidence Number 化、可选字段 null 化）。 */
  private findingView(row: ReviewFindingRow): ReviewFinding {
    return reviewFindingSchema.parse({
      id: row.id,
      review_run_id: row.review_run_id,
      mission_id: row.mission_id,
      finding_no: row.finding_no,
      title: row.title,
      category: row.category,
      severity: row.severity,
      observation: row.observation,
      evidence: row.evidence ?? null,
      impact: row.impact ?? null,
      suggestion: row.suggestion ?? null,
      estimated_cost: row.estimated_cost ?? null,
      confidence: row.confidence === null ? null : Number(row.confidence),
      disposition: row.disposition,
      disposition_reason: row.disposition_reason ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
  }

  /** 发起 Fresh-Eyes 审查：临时审查员 + 全新会话 + 零记忆注入清单。 */
  async prepareReview(missionId: string, body: FreshEyesRunBody): Promise<FreshEyesRunResponse> {
    const parsed = freshEyesRunBodySchema.parse(body);
    const mission = this.missions.requireMissionRow(missionId);
    if (mission.status === "archived" || mission.status === "completed") {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        loc(`使命状态 ${mission.status} 不能发起独立审查`, `A mission in status ${mission.status} can't start an independent review`),
        loc("仅未归档/未完成的使命可发起 Fresh-Eyes 审查", "Only a mission that isn't archived or completed can start a Fresh-Eyes review"),
      );
    }

    const ts = this.now();
    const agentId = this.newId();
    const agentRow: AgentRow = {
      id: agentId,
      mission_id: missionId,
      role: "temp_reviewer",
      name: "独立审查员",
      status: "active",
      behavior_tendency: null,
      memory_scope: "none",
      current_binding_id: null,
      created_at: ts,
      updated_at: ts,
    };
    this.store.insertAgent(agentRow);

    const session = await this.runtime.createSession(
      {
        harness: parsed.harness_id,
        title: `Fresh-Eyes 审查 · ${mission.title}`,
        ...(parsed.model !== undefined && parsed.model !== null ? { model: parsed.model } : {}),
        ...(parsed.effort !== undefined && parsed.effort !== null ? { effort: parsed.effort } : {}),
        ...(parsed.workspace_path !== undefined && parsed.workspace_path !== null
          ? { workspace_path: parsed.workspace_path }
          : {}),
      },
      // C7：审查员是 internal，零记忆作用域是字段保证的，不是标题猜的。
      { missionId, kind: "internal" },
    );

    const reviewRunId = this.newId();
    const row: ReviewRunRow = {
      id: reviewRunId,
      mission_id: missionId,
      cycle_id: null,
      reviewer_agent_id: agentId,
      reviewer_session_id: session.id,
      harness_id: parsed.harness_id,
      model: parsed.model ?? null,
      status: "running",
      isolation_json: JSON.stringify(ISOLATION),
      report_artifact_id: null,
      report_summary: null,
      started_at: ts,
      ended_at: null,
      created_at: ts,
    };
    this.store.insertReviewRun(row);

    const injection = buildInjection(this.memory, { kind: "reviewer", id: agentId }, { sessionId: session.id });
    const latest = this.latest(reviewRunId, row);
    this.missions.appendEvent(missionId, "review.started", {
      review_run: this.reviewRunView(latest),
      reviewer_agent_id: agentId,
      reviewer_session_id: session.id,
    });

    return freshEyesRunResponseSchema.parse({
      review_run: this.reviewRunView(latest),
      reviewer_agent_id: agentId,
      reviewer_session_id: session.id,
      injection,
    });
  }

  /** 落盘审查报告：写 findings + review_run completed + review.completed 事件。 */
  recordReport(missionId: string, reviewRunId: string, body: ReviewReportBody): ReviewReportResponse {
    const parsed = reviewReportBodySchema.parse(body);
    const row = this.store.getReviewRun(reviewRunId);
    if (row === undefined || row.mission_id !== missionId) {
      throw new HttpError(ERROR_CODES.REVIEW_NOT_FOUND, loc("审查记录不存在", "That review record doesn't exist"), null);
    }
    if (row.status !== "running" && row.status !== "pending") {
      throw new HttpError(ERROR_CODES.REVIEW_INVALID_STATE, loc("审查记录已结束，不能再写报告", "The review record has ended, so no more report can be written"), null);
    }
    this.missions.requireMissionRow(missionId);

    const ts = this.now();
    parsed.findings.forEach((finding, index) => {
      const findingRow: ReviewFindingRow = {
        id: this.newId(),
        review_run_id: reviewRunId,
        mission_id: missionId,
        finding_no: index + 1,
        title: finding.title,
        category: finding.category,
        severity: finding.severity,
        observation: finding.observation,
        evidence: finding.evidence ?? null,
        impact: finding.impact ?? null,
        suggestion: finding.suggestion ?? null,
        estimated_cost: null,
        confidence: finding.confidence ?? null,
        disposition: "unreviewed",
        disposition_reason: null,
        created_at: ts,
        updated_at: ts,
      };
      this.store.insertReviewFinding(findingRow);
    });

    this.store.updateReviewRun(reviewRunId, {
      status: "completed",
      report_summary: parsed.summary,
      ended_at: ts,
    });

    const latest = this.latest(reviewRunId, row);
    this.missions.appendEvent(missionId, "review.completed", {
      review_run: this.reviewRunView(latest),
      findings_count: parsed.findings.length,
    });

    return reviewReportResponseSchema.parse({ review_run: this.reviewRunView(latest) });
  }

  /** CT5：使命的审查运行列表（使命不存在 → 404 MISSION_NOT_FOUND）。 */
  listRuns(missionId: string): ReviewRun[] {
    this.missions.requireMissionRow(missionId);
    return this.store.listReviewRuns(missionId).map((row) => this.reviewRunView(row));
  }

  /** CT5：审查运行的发现项列表；run 不存在或不属于该使命 → 404 REVIEW_NOT_FOUND。 */
  listFindings(missionId: string, reviewRunId: string): ReviewFinding[] {
    const run = this.store.getReviewRun(reviewRunId);
    if (run === undefined || run.mission_id !== missionId) {
      throw new HttpError(ERROR_CODES.REVIEW_NOT_FOUND, loc("审查记录不存在", "That review record doesn't exist"), null);
    }
    return this.store.listReviewFindings(reviewRunId).map((row) => this.findingView(row));
  }

  /**
   * CT4-BE-05：审查发现处置 + 经主 Agent 审核沉淀到使命记忆（docs/CT4_SPEC.md §4.3、NM4）。
   * `sediment_to_memory=true` 时先写记忆再更新 finding（敏感/冲突由 HttpError 抛出，不留半状态），
   * 随后追加 `memory.updated` 使命事件。
   */
  disposeFinding(
    missionId: string,
    reviewRunId: string,
    findingId: string,
    rawBody: DisposeReviewFindingBody,
  ): DisposeReviewFindingResponse {
    const body = disposeReviewFindingBodySchema.parse(rawBody);
    const run = this.store.getReviewRun(reviewRunId);
    if (run === undefined || run.mission_id !== missionId) {
      throw new HttpError(ERROR_CODES.REVIEW_NOT_FOUND, loc("审查记录不存在", "That review record doesn't exist"), null);
    }
    const finding = this.store.getReviewFinding(findingId);
    if (
      finding === undefined ||
      finding.review_run_id !== reviewRunId ||
      finding.mission_id !== missionId
    ) {
      throw new HttpError(ERROR_CODES.REVIEW_NOT_FOUND, loc("审查发现不存在", "That review finding doesn't exist"), null);
    }
    const mission = this.missions.requireMissionRow(missionId);

    let memoryEntry: NxmEntry | null = null;
    if (body.sediment_to_memory === true) {
      const scopeId = `scope_mission_${missionId}`;
      // 作用域名称上限 120（与 MemoryProvisioner 一致，超长使命标题安全截断）。
      const scopeName = `使命：${mission.title}`;
      this.memory.ensureScopeById(scopeId, {
        kind: "mission",
        owner: "owner",
        name: scopeName.length > 120 ? scopeName.slice(0, 120) : scopeName,
        access_policy: "granted",
      });
      const sections = [
        finding.observation,
        finding.evidence ? `证据：${finding.evidence}` : null,
        finding.impact ? `影响：${finding.impact}` : null,
        finding.suggestion ? `建议：${finding.suggestion}` : null,
      ].filter((s): s is string => s !== null && s.trim() !== "");
      const title = finding.title.slice(0, 200);
      const bodyMd = (sections.join("\n\n") || finding.title).slice(0, 20000);
      const summary =
        finding.observation.replace(/\s+/g, " ").trim().slice(0, 200) || finding.title;
      // 先写入记忆再更新 finding：敏感/冲突失败时不留下"已处置但未沉淀"的半状态。
      const result = this.memory.upsertEntry(
        { kind: "owner" },
        {
          scope_id: scopeId,
          type: "feedback",
          title,
          summary,
          body_md: bodyMd,
          tags: ["fresh-eyes", "review"],
          source_refs: [reviewRunId, findingId],
          idempotency_key: `review:${reviewRunId}:${finding.finding_no}`,
          change_reason: "review finding adopted",
        },
      );
      memoryEntry = result.entry;
    }

    const ts = this.now();
    this.store.updateReviewFinding(findingId, {
      disposition: body.disposition,
      disposition_reason: body.disposition_reason ?? null,
      updated_at: ts,
    });

    if (memoryEntry !== null) {
      const opts: { cycleId?: string; agentId?: string } = {};
      if (run.cycle_id !== null) opts.cycleId = run.cycle_id;
      if (run.reviewer_agent_id !== null) opts.agentId = run.reviewer_agent_id;
      this.missions.appendEvent(
        missionId,
        "memory.updated",
        {
          source: "review_finding",
          review_run_id: reviewRunId,
          finding_id: findingId,
          entry: memoryEntry,
          scope_id: `scope_mission_${missionId}`,
        },
        opts,
      );
    }

    const latest = this.store.getReviewFinding(findingId)!;
    return disposeReviewFindingResponseSchema.parse({
      finding: this.findingView(latest),
      memory_entry: memoryEntry,
    });
  }
}
