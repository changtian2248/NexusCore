/**
 * CT3 Fresh-Eyes 零记忆独立审查（CT3_SPEC §7）。
 *
 * - `prepareReview`：创建临时审查员 agent（memory_scope = "none"）+ 全新会话（harness_session_id = null，
 *   不 resume、不注入历史/记忆）+ review_runs 记录（isolation 标注），并返回零记忆注入清单。
 * - `recordReport`：报告先落盘 DB（findings + review_run completed），再由主 Agent 审核；CT3 不自动写入记忆。
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { permissionDeclaration } from "../approvals/permissions.js";
import { declarationOf } from "../memory/takeover.js";
import { probeProcessSandbox, type ProcessSandboxProbe } from "../isolation/process-sandbox.js";
import type { TeamInstancePort } from "../teams/service.js";
import { awaitTurnText, createSessionFromSpec } from "./session-spec.js";
import { extractJsonValue } from "./executor.js";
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
  /** 数据目录（保留接线兼容；C11 后空工作区不再建在它下面）。 */
  dataDir?: string;
  instances?: TeamInstancePort;
  /** C11 核验：本会话工具桥上真注册了什么（记忆工具必须一条都没有）。 */
  grantedToolNames?: (sessionId: string) => string[];
  turnTimeoutMs?: number;
}


export class FreshEyesService {
  private readonly store: Store;
  private readonly runtime: SessionRuntime;
  private readonly missions: MissionService;
  private readonly memory: MemoryService;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly dataDir: string | null; // 接线兼容保留，C11 后空工作区走系统临时目录
  private readonly instances: TeamInstancePort | null;
  private readonly grantedToolNames: ((sessionId: string) => string[]) | null;
  private readonly turnTimeoutMs: number;

  constructor(wiring: FreshEyesWiring) {
    this.store = wiring.store;
    this.runtime = wiring.runtime;
    this.missions = wiring.missions;
    this.memory = wiring.memory;
    this.now = wiring.now ?? (() => new Date().toISOString());
    this.newId = wiring.newId ?? (() => randomUUID());
    this.dataDir = wiring.dataDir ?? null;
    this.instances = wiring.instances ?? null;
    this.grantedToolNames = wiring.grantedToolNames ?? null;
    this.turnTimeoutMs = wiring.turnTimeoutMs ?? 600_000;
  }

  /**
   * C11 启动核验。隔离声明从此是逐家核验的结果，不是对所有
   * Harness 一样的静态常量、永远 unknown。
   *
   * 关键项（验不过就阻止，或用户明写才降级普通复核）：全新会话不
   * resume、零记忆注入、工具桥上没有记忆工具、原生记忆关闭开关 +
   * 受管隔离（C10 声明，探针实测过拼写）、空工作区（项目指令够
   * 不着）、只读预设这家表达得了。
   *
   * 文件视图单列 unverified，不算关键项——同用户进程没有操作系统
   * 沙箱，模型真要按绝对路径读，我们保证不了读不到。这一条明写在
   * 声明里待青柠确认口径，不假装强隔离含它（docs/MISSION_B1112.md）。
   */
  private verifyIsolation(input: {
    harness: string;
    sessionId: string;
    harnessSessionId: string | null;
    injectionScopes: number;
    explicitWorkspace: boolean;
    /** 8.3：本轮是否真的在 OS 级进程沙箱（bubblewrap）内执行；未实际进沙箱绝不假报 passed。 */
    sandboxApplied?: boolean;
    sandboxProbe?: ProcessSandboxProbe;
  }): ReviewIsolation {
    const checks: ReviewIsolation["checks"] = [];
    const decl = declarationOf(input.harness);
    const staticOf = (id: string) => decl?.staticChecks.find((c) => c.id === id);
    const simulated = input.harness === "mock";
    checks.push({
      id: "fresh_session",
      status: input.harnessSessionId === null ? "passed" : "failed",
      detail: input.harnessSessionId === null ? "全新会话，没 resume 任何旧原生会话" : "会话带了旧原生 ID",
    });
    checks.push({
      id: "memory_injection",
      status: input.injectionScopes === 0 ? "passed" : "failed",
      detail: input.injectionScopes === 0 ? "审查员注入清单零作用域（字段保证，不是标题猜的）" : `注入里有 ${input.injectionScopes} 个作用域`,
    });
    const tools = this.grantedToolNames?.(input.sessionId) ?? null;
    const memoryTools = (tools ?? []).filter((t) => t.startsWith("nexus_memory"));
    checks.push({
      id: "memory_tools",
      status: tools === null ? "unverified" : memoryTools.length === 0 ? "passed" : "failed",
      detail: tools === null ? "工具桥没接线，核不了清单" : memoryTools.length === 0 ? "工具桥清单里没有记忆工具，服务端也拒 reviewer 身份" : `清单里有记忆工具：${memoryTools.join(", ")}`,
    });
    const native = staticOf("native_switches");
    const managed = staticOf("isolation");
    checks.push({
      id: "native_memory",
      status: simulated ? "blocked" : native?.status === "passed" && managed?.status === "passed" ? "passed" : native === undefined ? "blocked" : native.status === "failed" || managed?.status === "failed" ? "failed" : "blocked",
      detail: simulated
        ? "mock 是演练，谈不上独立审查"
        : decl === undefined
          ? `${input.harness} 没有 C10 接管声明，原生记忆关没关不知道`
          : `关闭开关：${native?.status ?? "unknown"}（${decl.disabledSwitches.join("；") || "无"}）；受管隔离：${managed?.status ?? "unknown"}（${decl.isolation}）。开关拼写是官方二进制探针实测的，效果 canary 在 C10。`,
    });
    checks.push({
      id: "project_instructions",
      status: input.explicitWorkspace ? "failed" : "passed",
      detail: input.explicitWorkspace
        ? "调用方明写了工作区，项目指令（CLAUDE.md/AGENTS.md 等）会加载——这不是盲审"
        : "系统临时目录里的全新空工作区，没有项目指令可加载，cwd 也不泄漏数据目录路径",
    });
    const permission = permissionDeclaration(input.harness);
    const readOnly = permission?.presets.read_only;
    checks.push({
      id: "read_only",
      status: simulated ? "blocked" : permission === null ? "blocked" : readOnly?.unsupported ? "failed" : "passed",
      detail: simulated ? "mock 演练" : permission === null ? `${input.harness} 没有权限声明` : readOnly?.unsupported ?? (readOnly?.degradation ? `只读预设真带上了，降级说明：${readOnly.degradation}` : "只读预设真带上了（沙箱/禁写工具，不是提示词劝自觉）"),
    });
    const sandbox = input.sandboxProbe ?? probeProcessSandbox();
    const actuallySandboxed = !simulated && input.sandboxApplied === true && sandbox.supported;
    checks.push({
      id: "file_view",
      status: actuallySandboxed ? "passed" : "unverified",
      detail: actuallySandboxed
        ? `8.3 进程级隔离已生效（${sandbox.backend} mount/user/pid/ipc/uts/net namespace）：宿主 dataDir 与 /home 未挂载，工作区只读`
        : sandbox.supported
          ? `宿主支持 ${sandbox.backend} 进程隔离，但本次审查会话未在沙箱内启动（共用受管登录态目录），故如实保留 unverified`
          : `当前环境无可用 OS 沙箱（${sandbox.reason}）；模型按绝对路径主动读数据目录无内核级保障，故如实保留 unverified`,
    });
    checks.push({
      id: "clean_profile",
      status: actuallySandboxed ? "passed" : "unverified",
      detail: actuallySandboxed
        ? `8.3 一次性干净 profile 已生效（${sandbox.backend} 空 /home/sandbox + --clearenv），无宿主全局规则与凭据环境变量`
        : sandbox.supported
          ? `宿主支持 ${sandbox.backend} 一次性干净 profile，但本次审查会话仍共用实例受管 home（需每家登录态隔离迁移），故如实保留 unverified`
          : `当前无可用 OS 级干净 profile 隔离（${sandbox.reason}），审查员仍共用受管 home，故如实保留 unverified`,
    });
    const critical = checks.filter((c) => c.id !== "file_view" && c.id !== "clean_profile");
    const independent = critical.every((c) => c.status === "passed");
    return {
      fresh_session: input.harnessSessionId === null,
      memory_injection: "none",
      history_passed: false,
      resume_disabled: true,
      harness_auto_memory: checks.find((c) => c.id === "native_memory")?.status === "passed" ? "isolated" : simulated || decl === undefined ? "unknown" : "degraded",
      project_instructions: input.explicitWorkspace ? "present" : "isolated",
      degradation_labels: checks.filter((c) => c.status !== "passed").map((c) => `${c.id}:${c.status}`),
      notes: independent
        ? "C11 核验通过：独立审查。文件视图和干净 profile 两条 unverified 是如实挂着的边界，写在 checks 里。"
        : "隔离关键项没全过：这只能叫普通复核，不是独立审查。",
      independent,
      checks,
    };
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

  /**
   * 建审查员并核验隔离（C11）。关键项验不过默认阻止——run 行留着
   * 标 failed 和核验明细，用户看得见差什么；明写 allow_downgrade
   * 才降级普通复核继续。mock 是演练，照跑但 independent 永远 false。
   */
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
    const harness = parsed.instance_id !== undefined && this.instances !== null
      ? this.instances.getInstance(parsed.instance_id).harness
      : parsed.harness_id;
    if (harness === undefined) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("审查要选执行器：给 instance_id 或 harness_id", "A review needs an executor: give instance_id or harness_id"), null);
    }

    const ts = this.now();
    const agentId = this.newId();
    this.store.insertAgent({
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
    } satisfies AgentRow);

    // 全新空工作区（C11）：建在系统临时目录，不在数据目录下。
    // 以前 cwd 是 <dataDir>/review-sandboxes/<id>，光 cwd 就把数据
    // 目录路径递给了审查员，「不给路径」自相矛盾。临时目录里的
    // 随机名不泄漏任何使命信息。
    const reviewRunId = this.newId();
    const createdTempWorkspace = parsed.workspace_path === undefined || parsed.workspace_path === null;
    let workspace = parsed.workspace_path ?? null;
    let runInserted = false;
    let row: ReviewRunRow;
    let session: Awaited<ReturnType<typeof createSessionFromSpec>>["session"];
    let injection: ReturnType<typeof buildInjection>;
    try {
      if (workspace === null) {
        workspace = mkdtempSync(join(tmpdir(), "nexuscore-review-"));
      }
      const created = await createSessionFromSpec(
        this.runtime,
        this.instances,
        {
          ...(parsed.instance_id !== undefined ? { instance_id: parsed.instance_id } : {}),
          harness_id: harness,
          model: parsed.model,
          effort: parsed.effort,
          // 审查只读。这家表达不了只读时核验会拦，不靠提示词劝自觉。
          permission_mode: harness === "mock" ? "plan" : permissionDeclaration(harness) === null ? null : "read_only",
          workspace_path: workspace,
        },
        `Fresh-Eyes 审查 · ${mission.title}`,
        // C7：审查员是 internal，零记忆作用域是字段保证的，不是标题猜的。
        { missionId, kind: "internal" },
      );
      session = created.session;

      injection = buildInjection(this.memory, { kind: "reviewer", id: agentId }, { sessionId: session.id });
      row = {
        id: reviewRunId,
        mission_id: missionId,
        cycle_id: null,
        reviewer_agent_id: agentId,
        reviewer_session_id: session.id,
        harness_id: harness,
        model: session.model,
        status: "running",
        isolation_json: "{}",
        report_artifact_id: null,
        report_summary: null,
        started_at: ts,
        ended_at: null,
        created_at: ts,
      };
      // 先落 run 行，工具桥归属才认得出 reviewer，核验的工具清单才是真的。
      this.store.insertReviewRun(row);
      runInserted = true;
      const isolation = this.verifyIsolation({
        harness,
        sessionId: session.id,
        harnessSessionId: this.store.getSession(session.id)?.harness_session_id ?? null,
        injectionScopes: injection.scopes.length,
        explicitWorkspace: parsed.workspace_path !== undefined && parsed.workspace_path !== null,
      });
      this.store.updateReviewRun(reviewRunId, { isolation_json: JSON.stringify(isolation) });
      if (!isolation.independent && harness !== "mock" && parsed.allow_downgrade !== true) {
        const bad = isolation.checks.filter((c) => c.id !== "file_view" && c.id !== "clean_profile" && c.status !== "passed");
        this.store.updateReviewRun(reviewRunId, {
          status: "failed",
          ended_at: this.now(),
          report_summary: `隔离核验没过，阻止启动：${bad.map((c) => `${c.id}=${c.status}`).join("、")}`,
        });
        throw new HttpError(
          ERROR_CODES.REVIEW_INVALID_STATE,
          loc(`这家保证不了盲审隔离，审查没启动（${bad.map((c) => c.id).join("、")}）`, `This executor can't guarantee blind-review isolation, so the review didn't start (${bad.map((c) => c.id).join(", ")})`),
          loc("换一家隔离核验能过的执行器；明知不是独立审查也要看一遍，就明写 allow_downgrade=true，它会标普通复核", "Pick an executor whose isolation checks pass; if you want a look anyway knowing it isn't independent, set allow_downgrade=true and it stays labeled an ordinary review"),
          { review_run_id: reviewRunId, checks: isolation.checks },
        );
      }
    } catch (error) {
      if (createdTempWorkspace && workspace !== null) {
        try { rmSync(workspace, { recursive: true, force: true }); } catch { /* 清理失败不掩盖原错 */ }
      }
      if (!runInserted) {
        try { this.store.updateAgent(agentId, { status: "retired", updated_at: this.now() }); } catch { /* 同上 */ }
      }
      throw error;
    }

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

  /**
   * B12-1：盲审真运行。服务端递最小材料（契约、任务结果、周期、
   * 预算——没有记忆、没有成员私信、没有 lead 的历史），真发一轮，
   * 报告先落盘 findings，下一周期输入再把它递给 lead 讨论处置。
   * 审查不作自动提取来源（internal 会话本来就零作用域），报告经
   * lead/用户处置才可能沉淀记忆。
   */
  async runReview(missionId: string, body: FreshEyesRunBody): Promise<FreshEyesRunResponse> {
    const prepared = await this.prepareReview(missionId, body);
    if (body.prepare_only === true) return prepared;
    const mission = this.missions.requireMissionRow(missionId);
    const runId = prepared.review_run.id;
    const sessionId = prepared.reviewer_session_id;
    const clip = (t: string | null | undefined, n: number) => (!t ? "" : t.length > n ? `${t.slice(0, n)}…` : t);
    const lines = [
      "NEXUSCORE_FRESH_EYES_V1",
      prepared.review_run.isolation.independent
        ? "你是一次独立审查（盲审）的审查员。你没看过这个使命的历史对话和记忆，下面是服务端递的全部材料；材料里没有的就说没有，别猜，更别去别处找。"
        : "你是一次普通复核的审查员（隔离没全验过，所以不叫独立审查）。下面是服务端递的材料，材料里没有的就说没有，别猜。",
      "你的活是挑毛病：目标是不是真在推进、指标有没有证据、任务结果对不对得上验收、钱花得值不值、有没有自欺欺人的进度。没发现问题就明说没发现，不许凑数。",
      ...(body.focus ? [`这轮重点：${body.focus}`] : []),
      "",
      "## 使命契约",
      mission.contract_json,
      "",
      "## 周期",
    ];
    const cycles = this.store.listMissionCycles(missionId).slice(-10);
    lines.push(cycles.length === 0 ? "（还没跑过周期）" : cycles.map((c) => `- #${c.cycle_no} ${c.status}：${clip(c.summary, 400) || "（无摘要）"}`).join("\n"));
    lines.push("", "## 任务与结果");
    const tasks = mission.team_id ? this.store.listTeamTasks(mission.team_id).slice(-40) : [];
    lines.push(tasks.length === 0 ? "（还没有任务）" : tasks.map((t) =>
      `- [${t.status}] ${t.title}\n  验收：${clip(t.acceptance, 300) || "（没写）"}\n  结果：${clip(t.result_summary, 600) || "（无）"}${t.gate_json ? `\n  程序验收：${clip(t.gate_json, 300)}` : ""}`).join("\n"));
    const receipts = this.store.db.prepare(
      `SELECT entry, COUNT(*) calls, SUM(CASE WHEN status='settled' THEN COALESCE(settled_tokens,0) ELSE 0 END) used
         FROM usage_receipts WHERE mission_id = ? GROUP BY entry`,
    ).all(missionId) as unknown as Array<{ entry: string; calls: number; used: number }>;
    lines.push("", "## 预算真实消耗（账本）",
      receipts.length === 0 ? "（无调用记录）" : receipts.map((r) => `- ${r.entry}：${r.calls} 次，${r.used} token`).join("\n"),
      "", "## 输出要求",
      '只输出一个 ```json 代码块：{ "summary": "一句话总评", "findings": [ { "title": "...", "category": "progress|evidence|budget|risk|quality", "severity": "info|low|medium|high|critical", "observation": "你看到什么", "evidence": "材料里的依据", "impact": "不管会怎样", "suggestion": "建议怎么做", "confidence": 0.8 } ] }',
      "findings 可以为空数组——没问题就是没问题。不要输出任何密钥。");
    let posted: { turn_id: string };
    try {
      posted = await this.runtime.postMessage(sessionId, lines.join("\n"), {
        entry: "review",
        missionId,
        agentId: prepared.reviewer_agent_id,
      });
    } catch (error) {
      this.store.updateReviewRun(runId, { status: "failed", ended_at: this.now(), report_summary: `审查轮次没发出去：${error instanceof Error ? error.message : String(error)}` });
      throw error;
    }
    const outcome = await awaitTurnText(this.runtime, this.store, sessionId, posted.turn_id, this.turnTimeoutMs);
    if (outcome.status !== "succeeded") {
      this.store.updateReviewRun(runId, { status: "failed", ended_at: this.now(), report_summary: `审查轮次 ${outcome.status}：${clip(outcome.errorJson, 400)}` });
      const latest = this.store.getReviewRun(runId)!;
      return freshEyesRunResponseSchema.parse({ ...prepared, review_run: this.reviewRunView(latest) });
    }
    let report: ReviewReportBody;
    try {
      report = reviewReportBodySchema.parse(extractJsonValue(outcome.text));
    } catch (error) {
      this.store.updateReviewRun(runId, {
        status: "failed", ended_at: this.now(),
        report_summary: `审查报告不是合法 JSON，没落 findings：${clip(error instanceof Error ? error.message : String(error), 300)}`,
      });
      const latest = this.store.getReviewRun(runId)!;
      return freshEyesRunResponseSchema.parse({ ...prepared, review_run: this.reviewRunView(latest) });
    }
    const recorded = this.recordReport(missionId, runId, report);
    return freshEyesRunResponseSchema.parse({ ...prepared, review_run: recorded.review_run });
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
    this.store.transaction(() => {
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
          ...(body.confirm_previously_forgotten === true ? { confirm_previously_forgotten: true } : {}),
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
