// CT4-BE-06：使命真实周期执行器（docs/CT4_SPEC.md §4.4、§4.5、§6）。
// 流程：Lead 绑定/团队 → 进度提示词 → 预算预留 → 等待模型轮次 → 解析/校验计划 →
// 应用计划（记忆/决策/团队任务）→ 目标评估与完成策略 → 调度/收尾。
// 失败一律走保守预算结算或释放，并按契约 wake_policy 计算下次唤醒。
import {
  ERROR_CODES,
  createDecisionBodySchema,
  leadCyclePlanSchema,
  missionContractSchema,
  type CreateDecisionBody,
  type LeadCyclePlan,
  type MissionContract,
  type MissionStatus,
  type TeamMember,
} from "@nexuscore/contracts";
import type {
  MissionCycleRow,
  MissionRow,
  Store,
  TriggerEventRow,
  TurnRow,
} from "../db.js";
import { HttpError } from "../errors.js";
import type { MemoryProvisioner } from "../memory/provisioning.js";
import type { MemoryService } from "../memory/service.js";
import { usageFromJson, usageTotalFromJson } from "../budget/usage.js";
import type { SessionRuntime } from "../runtime.js";
import type { TeamService } from "../teams/service.js";
import type { AgentService } from "./agents.js";
import type { MissionBudgetService } from "./budget.js";
import type { DecisionService } from "./decisions.js";
import type { MissionService } from "./service.js";
import { buildCycleInput, type CycleInput } from "./cycle-input.js";
import { evaluatePolicy, latestPolicyConfig } from "./policy.js";
import { evaluateChildPermission } from "../security/parent-permission.js";
import { SecurityAudit } from "../security/audit.js";
import type { PolicyActionCategory } from "@nexuscore/contracts";

/** 使命周期执行器构造参数。 */
export interface MissionCycleExecutorOptions {
  store: Store;
  runtime: SessionRuntime;
  service: MissionService;
  budget: MissionBudgetService;
  decisions: DecisionService;
  memory: MemoryService;
  provisioner: MemoryProvisioner;
  agents: AgentService;
  teams: TeamService;
  now?: () => string;
  leadPlanReserveTokens?: number;
  turnTimeoutMs?: number;
  pollIntervalMs?: number;
  /** B11：lead 规格（新成员默认继承，才有凭据）和换绑执行器，app 接线。 */
  leadSpec?: (missionId: string) => { instance_id?: string; harness_id?: string; model?: string | null; rehearsal: boolean };
  executeRebind?: (teamId: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** B12：盲审真跑（lead 申请或按契约节奏）。没接线就明说没跑。 */
  runReview?: (missionId: string, body: Record<string, unknown>) => Promise<{ review_run: { id: string; status: string; isolation: { independent: boolean } } }>;
}

const DEFAULT_LEAD_PLAN_RESERVE_TOKENS = 200_000;
const DEFAULT_TURN_TIMEOUT_MS = 600_000;
const DEFAULT_POLL_INTERVAL_MS = 20;
/** 已停止/终态使命：执行器不再写入计划结果。 */
const STOP_STATES: readonly string[] = ["paused", "archived", "completed"];
const TASK_PRIORITY_NUMBERS: Record<string, number> = {
  low: 10,
  medium: 50,
  high: 80,
  critical: 100,
};
const LEAD_PLAN_MARKER = "NEXUSCORE_LEAD_PLAN_V1";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** 统一口径（B2-4）：旧版分量求和还把推理重复加，现在转调账本口径函数。 */
export function usageTotalTokens(usageJson: string | null, harness?: string | null): number | null {
  return usageTotalFromJson(usageJson, harness);
}

/** A1：用量来源照 usage_json 原样带进台账。有数字不等于官方用量，mock 的数字就是 simulated。 */
export function usageSourceOf(
  usageJson: string | null,
): "provider" | "estimate" | "simulated" | "unknown" {
  return usageFromJson(usageJson)?.usage_source ?? "unknown";
}

/** 取最后一个 ```json / ``` 代码块内容；否则整段 trim；随后 JSON.parse。 */
/** 模型爱把可选字段写 null（instance_id: null）。递归删 null 值键，schema 里真可空的字段都有默认值或会在校验里报缺失——报缺失比报类型错好修。 */
export function stripNullOptionals(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNullOptionals);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([k, v]) => v !== null || !["instance_id","harness_id","max_attempts"].includes(k)).map(([k, v]) => [k, stripNullOptionals(v)]));
  }
  return value;
}

export function extractJsonValue(text: string): unknown {
  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
  let last: string | null = null;
  let match: RegExpExecArray | null = fencePattern.exec(text);
  while (match !== null) {
    last = match[1] ?? "";
    match = fencePattern.exec(text);
  }
  const raw = last !== null ? last.trim() : text.trim();
  return JSON.parse(raw) as unknown;
}

/** 计划任务优先级 → 团队任务板数值优先级（未知值按 medium）。 */
export function priorityToNumber(p: string): number {
  const value = TASK_PRIORITY_NUMBERS[p];
  return value === undefined ? 50 : value;
}

/** 上游配额/封禁类错误判断（NxcError / HttpError / TurnError 均可）。 */
export function isUpstreamQuotaError(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const record = err as { code?: unknown; message?: unknown };
  const code = typeof record.code === "string" ? record.code : "";
  const message = typeof record.message === "string" ? record.message : "";
  // A9 分类后认码就行；旧的 EXEC_FAILED+消息匹配留给没分类的旧轮次。
  if (code === ERROR_CODES.HARNESS_BLOCKED || code === ERROR_CODES.HARNESS_QUOTA_EXHAUSTED || code === ERROR_CODES.HARNESS_RATE_LIMITED) return true;
  if (code === ERROR_CODES.HARNESS_EXEC_FAILED && /quota|额度|limit|429/i.test(message)) {
    return true;
  }
  return false;
}

/** 按契约 wake_policy 计算下次唤醒时间与间隔。 */
export function computeNextWake(
  contract: MissionContract,
  nowMs: number,
  planNextWakeSeconds: number | null,
  defaultAgentDecidesIntervalSeconds = 3600,
): { next: string | null; intervalSeconds: number | null } {
  const policy = contract.wake_policy;
  if (policy.mode === "manual_only") return { next: null, intervalSeconds: null };
  const maxMs = policy.max_next_wake_days * 86_400_000;
  if (policy.mode === "interval") {
    const seconds = Math.max(
      policy.interval_seconds ?? policy.min_cooldown_seconds,
      policy.min_cooldown_seconds,
      1,
    );
    const next = new Date(Math.min(nowMs + seconds * 1000, nowMs + maxMs)).toISOString();
    return { next, intervalSeconds: seconds };
  }
  // agent_decides
  const seconds = Math.min(
    Math.max(
      planNextWakeSeconds ??
        Math.max(policy.min_cooldown_seconds, defaultAgentDecidesIntervalSeconds),
      policy.min_cooldown_seconds,
      1,
    ),
    policy.max_next_wake_days * 86_400,
  );
  const next = new Date(nowMs + seconds * 1000).toISOString();
  return { next, intervalSeconds: policy.min_cooldown_seconds };
}

/**
 * 计划语义校验：任务 key 非空且唯一、depends_on 存在且非自身、无依赖环、
 * assignee 必须是团队成员、decisions 逐条满足 createDecisionBodySchema。
 */
export function validatePlan(
  plan: LeadCyclePlan,
  members: TeamMember[],
  opts: { contract?: MissionContract; availableTokens?: number | null } = {},
): string[] {
  const errors: string[] = [];
  const keys = new Set<string>();

  // tasks：key 非空且唯一。
  for (let i = 0; i < plan.tasks.length; i += 1) {
    const task = plan.tasks[i]!;
    if (task.key.trim().length === 0) {
      errors.push(`tasks[${i}] key 不能为空`);
      continue;
    }
    if (keys.has(task.key)) {
      errors.push(`tasks[${i}] key 重复: ${task.key}`);
      continue;
    }
    keys.add(task.key);
  }

  // depends_on：必须存在且不能依赖自身。
  const graph = new Map<string, string[]>();
  for (const task of plan.tasks) {
    const deps: string[] = [];
    for (const dep of task.depends_on) {
      if (!keys.has(dep)) {
        errors.push(`任务 ${task.key} 依赖不存在的 key: ${dep}`);
        continue;
      }
      if (dep === task.key) {
        errors.push(`任务 ${task.key} 不能依赖自身`);
        continue;
      }
      deps.push(dep);
    }
    graph.set(task.key, deps);
  }

  // DFS 检测依赖环（0=未访问 1=访问中 2=已完成）。
  const color = new Map<string, number>();
  let cycleFound = false;
  const visit = (key: string): void => {
    if (cycleFound) return;
    const state = color.get(key) ?? 0;
    if (state === 2) return;
    if (state === 1) {
      cycleFound = true;
      return;
    }
    color.set(key, 1);
    for (const dep of graph.get(key) ?? []) {
      visit(dep);
      if (cycleFound) break;
    }
    color.set(key, 2);
  };
  for (const key of graph.keys()) {
    if ((color.get(key) ?? 0) === 0) visit(key);
    if (cycleFound) break;
  }
  if (cycleFound) errors.push("任务依赖存在环");

  // assignee_member_id 必须在当前团队成员中。
  const memberIds = new Set(members.map((member) => member.id));
  for (const task of plan.tasks) {
    const assignee = task.assignee_member_id;
    if (assignee !== undefined && assignee !== null && assignee !== "" && !memberIds.has(assignee)) {
      errors.push(`任务 ${task.key} assignee_member_id 不在团队成员中: ${assignee}`);
    }
  }

  // B11/B12：新成员 key、任务证据、配额总和、探索策略、换绑目标。
  const memberKeys = new Set<string>();
  const memberNames = new Set<string>();
  for (const member of plan.new_members) {
    if (memberKeys.has(member.key)) errors.push(`new_members key 重复: ${member.key}`);
    memberKeys.add(member.key);
    if (memberNames.has(member.name)) errors.push(`new_members 内部名字重复: ${member.name}`);
    memberNames.add(member.name);
    if (members.some((m) => m.name === member.name)) errors.push(`新成员名字和现有成员重复: ${member.name}`);
  }
  for (const task of plan.tasks) {
    if (task.assignee_key && !memberKeys.has(task.assignee_key)) {
      errors.push(`任务 ${task.key} assignee_key 不在 new_members 里: ${task.assignee_key}`);
    }
    if ((task.priority === "high" || task.priority === "critical") && task.evidence_sources.length === 0) {
      errors.push(`重要任务 ${task.key} 没附证据来源（evidence_sources）`);
    }
    if (task.task_kind === "exploration" && opts.contract?.resource_strategy === "lean") {
      errors.push(`精益策略不收探索任务: ${task.key}`);
    }
  }
  const quotaSum = plan.tasks.reduce((sum, t) => sum + (t.budget_tokens ?? 0), 0);
  if (opts.availableTokens !== null && opts.availableTokens !== undefined && quotaSum > opts.availableTokens) {
    errors.push(`任务配额总和 ${quotaSum} 超过使命可用额度 ${opts.availableTokens}`);
  }
  for (const request of plan.rebind_requests) {
    if (!memberIds.has(request.member_id)) errors.push(`换绑目标不是团队成员: ${request.member_id}`);
  }

  // decisions 逐条结构校验（requested_by_agent_id 应用时统一覆写）。
  for (let i = 0; i < plan.decisions.length; i += 1) {
    const parsed = createDecisionBodySchema.safeParse(plan.decisions[i]);
    if (!parsed.success) {
      errors.push(`decisions[${i}] 不合法: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
  }

  return errors;
}

type TurnErrorLike = { code: string; message: string; hint: string | null };

function parseTurnError(raw: string | null): TurnErrorLike | null {
  if (raw === null || raw === "") return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record["code"] !== "string" || typeof record["message"] !== "string") return null;
    return {
      code: record["code"],
      message: record["message"],
      hint: typeof record["hint"] === "string" ? record["hint"] : null,
    };
  } catch {
    return null;
  }
}

function parseCheckpoint(raw: string | null): Record<string, unknown> | null {
  if (raw === null || raw === "") return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

type AwaitTurnResult =
  | { timedOut: true; turn: TurnRow | null }
  | { timedOut: false; turn: TurnRow };

/**
 * B12 目标核验：lead 自报 complete 不算数。契约每个指标都要有
 * 本轮 metric_updates，数字按基线→目标方向比，非数字要和目标
 * 原文相等。没指标就是没法核——进决策让用户判，不自动完成。
 */
export function verifyMetrics(
  contract: MissionContract,
  updates: Array<{ name: string; current: string }>,
): { verified: boolean; detail: string } {
  if (contract.metrics.length === 0) return { verified: false, detail: "契约没写成功指标，服务端没法核验" };
  const byName = new Map(updates.map((u) => [u.name, u.current]));
  const bad: string[] = [];
  for (const metric of contract.metrics) {
    const current = byName.get(metric.name);
    if (current === undefined) { bad.push(`${metric.name}：本轮没报当前值`); continue; }
    const num = (v: string | null) => {
      if (v === null) return null;
      const m = v.replace(/[,，]/g, "").match(/-?\d+(\.\d+)?/);
      return m ? Number(m[0]) : null;
    };
    const cur = num(current); const target = num(metric.target); const base = num(metric.baseline);
    const ok = cur !== null && target !== null
      ? (base !== null && base > target ? cur <= target : cur >= target)
      : current.trim() === metric.target.trim();
    if (!ok) bad.push(`${metric.name}：当前 ${current}，目标 ${metric.target}`);
  }
  return bad.length === 0
    ? { verified: true, detail: `全部 ${contract.metrics.length} 个指标达到契约目标` }
    : { verified: false, detail: bad.join("；") };
}

/** 真实使命周期执行器。 */
export class MissionCycleExecutor {
  private readonly store: Store;
  private readonly runtime: SessionRuntime;
  private readonly service: MissionService;
  private readonly budget: MissionBudgetService;
  private readonly decisions: DecisionService;
  private readonly memory: MemoryService;
  private readonly provisioner: MemoryProvisioner;
  private readonly agents: AgentService;
  private readonly teams: TeamService;
  private readonly now: () => string;
  private readonly leadPlanReserveTokens: number;
  private readonly turnTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly leadSpec: MissionCycleExecutorOptions["leadSpec"];
  private readonly executeRebind: MissionCycleExecutorOptions["executeRebind"];
  private readonly runReview: MissionCycleExecutorOptions["runReview"];

  constructor(options: MissionCycleExecutorOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.service = options.service;
    this.budget = options.budget;
    this.decisions = options.decisions;
    this.memory = options.memory;
    this.provisioner = options.provisioner;
    this.agents = options.agents;
    this.teams = options.teams;
    this.now = options.now ?? (() => new Date().toISOString());
    this.leadPlanReserveTokens = options.leadPlanReserveTokens ?? DEFAULT_LEAD_PLAN_RESERVE_TOKENS;
    this.turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.leadSpec = options.leadSpec;
    this.executeRebind = options.executeRebind;
    this.runReview = options.runReview;
  }

  /** 计划应用幂等账：崩在建任务中途，下一回不重复建（B11-3）。 */
  private appliedEntity(cycleId: string, kind: string, key: string): string | null {
    const row = this.store.db
      .prepare("SELECT entity_id FROM mission_plan_applications WHERE cycle_id = ? AND kind = ? AND key = ?")
      .get(cycleId, kind, key) as { entity_id: string | null } | undefined;
    return row === undefined ? null : (row.entity_id ?? "");
  }
  /**
   * D10：同步实体和幂等账同生共死。以前先建任务再记账，杀在两步
   * 中间，账上没有、任务却在，同周期再应用就重复建。事务现在可
   * 嵌套（db-guard），实体自己开的事务也不会把外层顶掉。异步的
   * 建成员包不了（await 期间别的写会进同一个事务），它靠成员名
   * 和周期中断兜底，文档里明说了这个残口。
   */
  private applyOnce<T>(cycleId: string, kind: string, key: string, make: () => T, record: (made: T) => { entityId: string | null; detail?: unknown }): T {
    return this.store.transaction(() => {
      const made = make();
      const r = record(made);
      this.recordApplied(cycleId, kind, key, r.entityId, r.detail);
      return made;
    });
  }
  private recordApplied(cycleId: string, kind: string, key: string, entityId: string | null, detail?: unknown): void {
    this.store.db
      .prepare("INSERT OR IGNORE INTO mission_plan_applications (cycle_id, kind, key, entity_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(cycleId, kind, key, entityId, detail === undefined ? null : JSON.stringify(detail), this.now());
  }

  /** 执行一个 running 周期；内部吞掉业务失败并落库，未预期异常交由 worker 兜底。 */
  async run(
    missionInput: MissionRow,
    cycleInput: MissionCycleRow,
    trigger: TriggerEventRow,
  ): Promise<void> {
    // 1. 复查：使命停止态或周期非 running 直接返回（不写事件）。
    const initialMission = this.store.getMission(missionInput.id);
    const initialCycle = this.store.getMissionCycle(cycleInput.id);
    if (initialMission === undefined || initialCycle === undefined) return;
    if (STOP_STATES.includes(initialMission.status)) return;
    if (initialCycle.status !== "running") return;
    let mission: MissionRow = initialMission;
    let cycle: MissionCycleRow = initialCycle;

    const contract = missionContractSchema.parse(JSON.parse(mission.contract_json) as unknown);
    const missionScopeId = `scope_mission_${mission.id}`;

    // 2. 主 Agent 绑定（内部会话 + active binding）。
    let lead: Awaited<ReturnType<AgentService["ensureLeadBinding"]>>;
    try {
      lead = await this.agents.ensureLeadBinding(mission);
    } catch (error) {
      this.finishFailure(mission.id, cycle.id, contract, "lead_binding_failed", errorMessage(error));
      return;
    }
    const leadSessionId = lead.binding.session_id ?? lead.session.id;

    // 3. 团队 + 作用域供给。
    let teamInfo: { team: { id: string }; leadMemberId: string };
    try {
      teamInfo = await this.agents.ensureMissionTeam(mission, lead);
    } catch (error) {
      this.finishFailure(mission.id, cycle.id, contract, "team_setup_failed", errorMessage(error));
      return;
    }
    const refreshedMission = this.store.getMission(mission.id);
    if (refreshedMission !== undefined) mission = refreshedMission;
    let teamDetail: ReturnType<TeamService["getTeamDetail"]>;
    try {
      teamDetail = this.teams.getTeamDetail(teamInfo.team.id);
      this.provisioner.ensureMissionScopes(mission, {
        leadAgentId: lead.agent.id,
        leadAgentName: lead.agent.name,
        leadSessionId,
        teamId: teamInfo.team.id,
        teamMemberSessionIds: teamDetail.members.map((member) => member.session_id),
      });
    } catch (error) {
      this.finishFailure(mission.id, cycle.id, contract, "team_setup_failed", errorMessage(error));
      return;
    }

    // 4. 构建 Lead 提示词（无任何密钥）。
    const budgetView = this.budget.getView(mission.id);
    const completedCycles = this.store
      .listMissionCycles(mission.id)
      .filter((row) => row.status === "completed" && row.id !== cycle.id);
    const lastCompleted =
      completedCycles.length > 0 ? completedCycles[completedCycles.length - 1]! : null;
    const pendingDecisionTitles = this.decisions
      .listDecisions(mission.id, { status: "pending" })
      .map((decision) => decision.title);
    const teamMembers = teamDetail.members.map((member) => ({
      member_id: member.id,
      name: member.name,
      role: member.role,
      harness_id: member.harness_id,
      model: member.model,
    }));
    let memoryIndexText = "";
    try {
      memoryIndexText = this.memory.index({ kind: "agent", id: lead.agent.id }, missionScopeId, {
        maxTokens: 800,
      }).content;
    } catch {
      memoryIndexText = "";
    }
    const loopInput = buildCycleInput(this.store, mission, contract, cycle);
    const prompt = this.buildPrompt({
      cycleInput: loopInput,
      contract,
      mission,
      cycle,
      trigger,
      budgetView,
      lastCycleSummary: lastCompleted?.summary ?? null,
      pendingDecisionTitles,
      teamMembers,
      memoryIndexText,
    });

    // 5. 预算预留（Lead 规划回合）。
    const reserve = this.budget.reserve(mission.id, {
      tokens: this.leadPlanReserveTokens,
      agentId: lead.agent.id,
      cycleId: cycle.id,
      source: "unknown",
      entry: "mission_planning",
      sessionId: leadSessionId,
    });
    if (!reserve.ok) {
      this.service.failCycle(cycle.id, {
        reason: "budget_exceeded",
        summary: "预算不足，未执行规划",
        missionStatus: "budget_blocked",
        nextWakeAt: null,
      });
      return;
    }

    // 6. 发送规划轮次（轮次未创建时释放预留）。
    let posted: { turn_id: string };
    try {
      posted = await this.runtime.postMessage(leadSessionId, prompt, {
        entry: "mission_planning",
        missionId: mission.id,
        agentId: lead.agent.id,
        cycleId: cycle.id,
        receiptId: reserve.entry.id,
      });
    } catch (error) {
      const message = errorMessage(error);
      this.budget.release(mission.id, reserve.entry.id);
      if (isUpstreamQuotaError(error)) {
        this.failUpstreamQuota(mission.id, cycle.id, lead.agent.id, message);
      } else {
        this.finishFailure(mission.id, cycle.id, contract, "lead_turn_error", message);
      }
      return;
    }

    // 7. 等待轮次终态；失败/超时按已调用模型保守结算。
    const turnOutcome = await this.awaitTurn(leadSessionId, posted.turn_id);
    const settledUsage = usageTotalTokens(turnOutcome.turn?.usage_json ?? null);
    const settledSource = usageSourceOf(turnOutcome.turn?.usage_json ?? null);
    if (turnOutcome.timedOut || turnOutcome.turn === null || turnOutcome.turn.status !== "succeeded") {
      this.settleReserve(mission.id, reserve.entry.id, settledUsage, settledSource);
      let message: string;
      let turnError: TurnErrorLike | null = null;
      if (turnOutcome.timedOut) {
        message = `lead turn timeout after ${this.turnTimeoutMs}ms`;
      } else {
        turnError = parseTurnError(turnOutcome.turn?.error_json ?? null);
        message =
          turnError?.message ?? `lead turn ${turnOutcome.turn?.status ?? "failed"}`;
      }
      if (isUpstreamQuotaError(turnError)) {
        this.failUpstreamQuota(mission.id, cycle.id, lead.agent.id, message);
      } else {
        this.finishFailure(
          mission.id,
          cycle.id,
          contract,
          turnOutcome.timedOut ? "lead_turn_timeout" : "lead_turn_failed",
          message,
        );
      }
      return;
    }
    this.settleReserve(mission.id, reserve.entry.id, settledUsage, settledSource);

    // 8. 复查：等待期间可能被暂停/取消/归档 → 不应用计划。
    if (!this.assertStillRunning(mission.id, cycle.id)) return;
    const freshMission = this.store.getMission(mission.id);
    const freshCycle = this.store.getMissionCycle(cycle.id);
    if (freshMission === undefined || freshCycle === undefined) return;
    mission = freshMission;
    cycle = freshCycle;
    const cpBefore = parseCheckpoint(cycle.checkpoint_json);
    const alreadyApplied = cpBefore !== null && cpBefore["phase"] === "applied";

    let text = await this.collectTurnText(leadSessionId, posted.turn_id);

    // 9/10. 解析+语义校验。真模型真撞过：可选字段写 null、多带
    // 未知键、精益策略下把活标成 exploration。一轮格式错就废掉
    // 整个周期太贵——先归一常见形状（null 可选字段删掉），还不对
    // 就把校验错误递回去给 lead 一次改的机会，第二次还不对才失败。
    let plan: LeadCyclePlan | null = null;
    let lastPlanError = "";
    for (let attempt = 0; attempt < 2 && plan === null; attempt += 1) {
      try {
        const candidate = leadCyclePlanSchema.parse(stripNullOptionals(extractJsonValue(text)));
        const errors = validatePlan(candidate, teamDetail.members.filter((m) => !m.removed_at), {
          contract,
          availableTokens: this.budget.getView(mission.id).available_tokens,
        });
        if (errors.length === 0) { plan = candidate; break; }
        lastPlanError = errors.join("; ");
      } catch (error) {
        lastPlanError = errorMessage(error);
      }
      if (attempt === 1) break;
      if (!this.assertStillRunning(mission.id, cycle.id)) return;
      const retryReserve = this.budget.reserve(mission.id, {
        tokens: this.leadPlanReserveTokens,
        agentId: lead.agent.id,
        cycleId: cycle.id,
        source: "unknown",
        entry: "mission_planning",
        sessionId: leadSessionId,
      });
      if (!retryReserve.ok) break;
      try {
        const retry = await this.runtime.postMessage(leadSessionId,
          `你这轮的计划没过校验：${lastPlanError.slice(0, 1000)}\n不要调用工具。只重交改好的 JSON 代码块（NEXUSCORE_LEAD_PLAN_V1 的同一格式），意图别变，只修被指出的地方：可选字段没值就整个删掉，不要写 null；不要加格式里没有的键；精益策略下 task_kind 只能是 work。`,
          { entry: "mission_planning", missionId: mission.id, agentId: lead.agent.id, cycleId: cycle.id, receiptId: retryReserve.entry.id });
        const retryOutcome = await this.awaitTurn(leadSessionId, retry.turn_id);
        this.settleReserve(
          mission.id,
          retryReserve.entry.id,
          usageTotalTokens(retryOutcome.turn?.usage_json ?? null),
          usageSourceOf(retryOutcome.turn?.usage_json ?? null),
        );
        if (retryOutcome.timedOut || retryOutcome.turn?.status !== "succeeded") break;
        text = await this.collectTurnText(leadSessionId, retry.turn_id);
      } catch {
        this.budget.release(mission.id, retryReserve.entry.id);
        break;
      }
    }
    if (plan === null) {
      this.finishFailure(mission.id, cycle.id, contract, "lead_plan_invalid", lastPlanError);
      return;
    }

    // 11. planned 检查点（恢复自 applied 时绝不回退覆盖 phase）。
    if (!alreadyApplied) {
      this.service.checkpointCycle(cycle.id, {
        phase: "planned",
        cycle_id: cycle.id,
        cycle_no: cycle.cycle_no,
        trigger_kind: trigger.kind,
        contract_version: mission.current_version,
        plan_summary: plan.summary,
        assessment: plan.assessment,
        task_keys: plan.tasks.map((task) => task.key),
        decisions_count: plan.decisions.length,
        memory_updates_count: plan.memory_updates.length,
        complete: plan.complete,
      });
    }

    // 12/13. 应用计划（已 applied 的周期只做收尾，不重复创建实体，同时恢复计数）。
    let budgetDecisionId: string | null =
      alreadyApplied && typeof cpBefore?.["budget_decision_id"] === "string"
        ? (cpBefore["budget_decision_id"] as string)
        : (this.appliedEntity(cycle.id, "budget", "increase") || null);

    const appliedCounts = alreadyApplied
      ? {
          tasks: Array.isArray(cpBefore?.["task_ids"]) ? cpBefore["task_ids"].length : 0,
          members: Array.isArray(cpBefore?.["member_ids"]) ? cpBefore["member_ids"].length : 0,
          approvals: Array.isArray(cpBefore?.["approval_ids"]) ? cpBefore["approval_ids"].length : 0,
          decisions: Array.isArray(cpBefore?.["decision_ids"]) ? cpBefore["decision_ids"].length : 0,
          memory: Array.isArray(cpBefore?.["memory_entry_ids"]) ? cpBefore["memory_entry_ids"].length : 0,
          deferred: 0,
        }
      : { tasks: 0, members: 0, approvals: 0, decisions: 0, memory: 0, deferred: 0 };
    if (!alreadyApplied) {
      const memoryEntryIds: string[] = [];
      const skippedMemory: Array<{ index: number; title: string; code: string }> = [];
      // C2：计划应用的每个执行点先过策略引擎。以前任务和记忆不问
      // 策略直接落库，建成员只查预设矩阵、覆盖项没人看——选了
      // 「严格监督」和没选一个样。判定三态：放行真执行；要审批进
      // 统一收件箱（批准后由执行记录真执行，批哪件动哪件，无关的
      // 不阻塞）；拒绝就不做并落审计+检查点，下一周期 lead 看得见。
      const policyConfig = latestPolicyConfig(this.store, mission);
      const audit = new SecurityAudit(this.store, this.now);
      const policyDenied: Array<{ action: string; key: string; reasons: string[] }> = [];
      const policyApprovalIds: string[] = [];
      const leadSession = this.store.getSession(leadSessionId);
      const teamRow = this.store.getTeam(teamInfo.team.id);
      const gate = (action: PolicyActionCategory, key: string) => {
        const verdict = evaluatePolicy(mission.id, policyConfig, {
          mission_id: mission.id, action, actor: "agent", agent_id: lead.agent.id,
        });
        audit.record({
          actor: `agent:${lead.agent.id}`, action: `policy.${action}`,
          objectKind: "mission", objectId: mission.id,
          result: verdict.decision === "allow" ? "allowed" : verdict.decision === "deny" ? "denied" : "info",
          authorization: `preset:${verdict.preset}${verdict.hard_rule ? ` hard_rule:${verdict.hard_rule}` : ""}`,
          detail: { key, decision: verdict.decision, cycle_id: cycle.id, reasons: verdict.reasons },
        });
        if (verdict.decision === "deny") policyDenied.push({ action, key, reasons: verdict.reasons });
        return verdict;
      };

      // a. memory_updates
      for (let i = 0; i < plan.memory_updates.length; i += 1) {
        if (!this.assertStillRunning(mission.id, cycle.id)) return;
        const update = plan.memory_updates[i]!;
        const memoryVerdict = gate("memory_write", `m${i}`);
        if (memoryVerdict.decision === "deny") {
          skippedMemory.push({ index: i, title: update.title, code: "POLICY_DENIED" });
          continue;
        }
        if (memoryVerdict.decision === "requires_approval") {
          if (this.appliedEntity(cycle.id, "memory", String(i)) === null) {
            const approval = this.store.transaction(() => { const approval = this.teams.requestApproval(teamInfo.team.id, "mission_memory", teamInfo.leadMemberId,
              { mission_id: mission.id, cycle_id: cycle.id, scope_id: missionScopeId, agent_id: lead.agent.id,
                update: update as unknown as Record<string, unknown>, idempotency_key: `cycle:${cycle.id}:m${i}` },
              `使命 lead 想写一条记忆「${update.title}」（${memoryVerdict.preset} 下记忆写入要审批）：${update.summary}`);
              this.recordApplied(cycle.id, "memory", String(i), null, { approval_id: approval.id }); return approval; });
            policyApprovalIds.push(approval.id);
            appliedCounts.approvals += 1;
          }
          continue;
        }
        try {
          const result = this.memory.upsertEntry(
            { kind: "agent", id: lead.agent.id },
            {
              scope_id: missionScopeId,
              type: update.type,
              title: update.title,
              summary: update.summary,
              body_md: update.body_md,
              tags: update.tags,
              source_refs: [],
              ...(update.experience !== undefined ? { experience: update.experience } : {}),
              idempotency_key: `cycle:${cycle.id}:m${i}`,
              change_reason: "lead cycle plan",
            },
          );
          memoryEntryIds.push(result.entry.id);
          this.service.appendEvent(
            mission.id,
            "memory.updated",
            {
              source: "cycle_plan",
              entry: result.entry,
              created: result.created,
              scope_id: missionScopeId,
            },
            { cycleId: cycle.id, agentId: lead.agent.id },
          );
        } catch (error) {
          if (
            error instanceof HttpError &&
            (error.code === ERROR_CODES.MEMORY_SENSITIVE_CONTENT ||
              error.code === ERROR_CODES.MEMORY_CONFLICT)
          ) {
            skippedMemory.push({ index: i, title: update.title, code: error.code });
            continue;
          }
          this.finishFailure(
            mission.id,
            cycle.id,
            contract,
            "plan_apply_failed",
            errorMessage(error),
          );
          return;
        }
      }
      if (!this.assertStillRunning(mission.id, cycle.id)) return;

      // b. budget_increase_request（与幂等账同事务，防崩溃重复建）
      if (plan.budget_increase_request !== null && this.appliedEntity(cycle.id, "budget", "increase") === null) {
        try {
          const decision = this.applyOnce(
            cycle.id,
            "budget",
            "increase",
            () => this.budget.requestIncrease(
              mission.id,
              {
                amount_tokens: plan.budget_increase_request!.amount_tokens,
                reason: plan.budget_increase_request!.reason,
              },
              lead.agent.id,
            ),
            (d) => ({ entityId: d.id }),
          );
          budgetDecisionId = decision.id;
        } catch (error) {
          this.finishFailure(
            mission.id,
            cycle.id,
            contract,
            "plan_apply_failed",
            errorMessage(error),
          );
          return;
        }
      }
      if (!this.assertStillRunning(mission.id, cycle.id)) return;

      // c. decisions（与幂等账同事务）
      const decisionIds: string[] = [];
      for (let di = 0; di < plan.decisions.length; di += 1) {
        const decisionBody = plan.decisions[di]!;
        const doneDecision = this.appliedEntity(cycle.id, "decision", String(di));
        if (doneDecision !== null) { if (doneDecision) decisionIds.push(doneDecision); continue; }
        if (!this.assertStillRunning(mission.id, cycle.id)) return;
        try {
          if (decisionBody.kind === "budget_increase") {
            const requested =
              decisionBody.cost_impact_tokens !== undefined &&
              decisionBody.cost_impact_tokens !== null &&
              decisionBody.cost_impact_tokens > 0
                ? decisionBody.cost_impact_tokens
                : 1;
            const created = this.applyOnce(
              cycle.id,
              "decision",
              String(di),
              () => this.budget.requestIncrease(
                mission.id,
                { amount_tokens: requested, reason: decisionBody.background || decisionBody.title },
                lead.agent.id,
              ),
              (c) => ({ entityId: c.id }),
            );
            decisionIds.push(created.id);
          } else {
            const created = this.applyOnce(
              cycle.id,
              "decision",
              String(di),
              () => this.decisions.createDecision(mission.id, {
                ...decisionBody,
                requested_by_agent_id: lead.agent.id,
              }),
              (c) => ({ entityId: c.id }),
            );
            decisionIds.push(created.id);
          }
        } catch (error) {
          this.finishFailure(
            mission.id,
            cycle.id,
            contract,
            "plan_apply_failed",
            errorMessage(error),
          );
          return;
        }
      }
      if (!this.assertStillRunning(mission.id, cycle.id)) return;

      // d0. new_members：lead 自己组队。授权矩阵允许 + 上限内 +
      // 不是完全放行，直接建人带 brief；否则进统一审批收件箱，
      // 批准真建人（B5 spawn_member）。任务先挂着，不假装派上了。
      const keyToMemberId = new Map<string, string>();
      const pendingMemberKeys = new Set<string>();
      const deniedMemberKeys = new Set<string>();
      const memberApprovalIds: string[] = [];
      const leadDefaults = this.leadSpec?.(mission.id) ?? { rehearsal: false };
      const spawnVerdict = gate("team_member_create", "new_members");
      for (const member of plan.new_members) {
        if (!this.assertStillRunning(mission.id, cycle.id)) return;
        const done = this.appliedEntity(cycle.id, "member", member.key);
        if (done !== null) {
          if (done) {
            keyToMemberId.set(member.key, done);
          } else {
            const detailRow = this.store.db
              .prepare("SELECT detail_json FROM mission_plan_applications WHERE cycle_id = ? AND kind = 'member' AND key = ?")
              .get(cycle.id, member.key) as { detail_json: string | null } | undefined;
            const detail = parseCheckpoint(detailRow?.detail_json ?? null);
            if (detail?.["denied"] === true) deniedMemberKeys.add(member.key);
            else pendingMemberKeys.add(member.key);
          }
          continue;
        }
        const spec = {
          name: member.name.slice(0, 40),
          harness_id: member.harness_id ?? leadDefaults.harness_id ?? "",
          ...((member.instance_id ?? (member.harness_id === undefined ? leadDefaults.instance_id : undefined)) ? { instance_id: (member.instance_id ?? leadDefaults.instance_id)! } : {}),
          ...((member.model ?? (member.harness_id === undefined ? leadDefaults.model : null)) ? { model: (member.model ?? leadDefaults.model)! } : {}),
          ...(member.effort ? { effort: member.effort } : {}),
          // C2：没指定权限就继承 lead 的，不落到默认 workspace——
          // 只读 lead 建的成员默认也只读，提权必须明说并过审批。
          permission_mode: member.permission_mode ?? leadSession?.permission_mode ?? undefined,
          ...(member.workspace_path ? { workspace_path: member.workspace_path } : {}),
        };
        if (spec.harness_id === "") {
          this.finishFailure(mission.id, cycle.id, contract, "plan_apply_failed", `新成员 ${member.name} 没执行器，lead 也没可继承的`);
          return;
        }
        const activeCount = this.store.listTeamMembers(teamInfo.team.id).filter((m) => !m.removed_at).length;
        // C2 父子权限：等级和工作区路径一起判。只读 lead 建能写的
        // 成员、成员工作区指到团队之外，都进审批；凭据目录直接拒。
        const child = evaluateChildPermission({
          parentMode: leadSession?.permission_mode,
          childMode: spec.permission_mode,
          childWorkspace: member.workspace_path,
          allowedRoots: [leadSession?.workspace_path, teamRow?.workspace_path, mission.workspace_path],
        });
        if (child.action === "deny" || spawnVerdict.decision === "deny") {
          policyDenied.push({ action: "team_member_create", key: member.key, reasons: child.action === "deny" ? child.reasons : spawnVerdict.reasons });
          deniedMemberKeys.add(member.key);
          this.recordApplied(cycle.id, "member", member.key, null, { denied: true });
          continue;
        }
        if (spawnVerdict.decision === "allow" && child.action === "allow" && activeCount < contract.max_team_members) {
          try {
            const created = await this.teams.addMember(teamInfo.team.id, spec);
            this.store.updateSession(created.session_id, {
              pending_handoff: `你是使命团队的新成员「${member.name}」。lead 给你的 brief：\n${member.brief}\n\n使命契约：${mission.contract_json}`,
            });
            keyToMemberId.set(member.key, created.id);
            this.recordApplied(cycle.id, "member", member.key, created.id);
            appliedCounts.members += 1;
            this.service.appendEvent(mission.id, "agent.created", { member: created, key: member.key, brief: member.brief }, { cycleId: cycle.id, agentId: lead.agent.id });
          } catch (error) {
            this.finishFailure(mission.id, cycle.id, contract, "plan_apply_failed", errorMessage(error));
            return;
          }
        } else {
          const why = [
            ...(spawnVerdict.decision !== "allow" ? [`授权档位 ${spawnVerdict.preset}（含覆盖项）下建成员要审批`] : []),
            ...child.reasons,
            ...(activeCount >= contract.max_team_members ? [`已达成员上限 ${contract.max_team_members}`] : []),
          ].join("；");
          const approval = this.store.transaction(() => { const approval = this.teams.requestApproval(teamInfo.team.id, "spawn_member", teamInfo.leadMemberId,
            { spec, brief: member.brief, mission_id: mission.id, cycle_id: cycle.id },
            `使命 lead 想加成员「${member.name}」（${why}）：${member.brief}`);
            this.recordApplied(cycle.id, "member", member.key, null, { approval_id: approval.id }); return approval; });
          memberApprovalIds.push(approval.id);
          pendingMemberKeys.add(member.key);
          appliedCounts.approvals += 1;
        }
      }

      // d1. rebind_requests：默认进审批，契约明写才自己换。
      const rebindApprovalIds: string[] = [];
      for (const request of plan.rebind_requests) {
        const key = request.member_id;
        if (this.appliedEntity(cycle.id, "rebind", key) !== null) continue;
        const payload = { ...request, mission_id: mission.id, cycle_id: cycle.id } as unknown as Record<string, unknown>;
        if (contract.allow_autonomous_rebind && this.executeRebind !== undefined) {
          try {
            const result = await this.executeRebind(teamInfo.team.id, payload);
            this.recordApplied(cycle.id, "rebind", key, String(result["session_id"] ?? ""), result);
          } catch (error) {
            this.finishFailure(mission.id, cycle.id, contract, "plan_apply_failed", errorMessage(error));
            return;
          }
        } else {
          const target = this.store.getTeamMember(request.member_id);
          const approval = this.store.transaction(() => { const approval = this.teams.requestApproval(teamInfo.team.id, "rebind_member", teamInfo.leadMemberId, payload,
            `使命 lead 申请把「${target?.name ?? request.member_id}」换到 ${request.harness_id}${request.model ? ` / ${request.model}` : ""}：${request.reason}。身份和任务保留，新会话带交接。`);
            this.recordApplied(cycle.id, "rebind", key, null, { approval_id: approval.id }); return approval; });
          rebindApprovalIds.push(approval.id);
          appliedCounts.approvals += 1;
        }
      }

      // d. tasks（团队任务板；依赖按已创建 taskId 解析）
      const keyToTaskId = new Map<string, string>();
      const taskApprovalByKey = new Map<string, string>();
      const taskVerdict = gate("task_create", "tasks");
      const taskIds: string[] = [];
      const budgetNow = this.budget.getView(mission.id);
      for (const task of plan.tasks) {
        const doneTask = this.appliedEntity(cycle.id, "task", task.key);
        if (doneTask !== null) {
          if (doneTask) {
            keyToTaskId.set(task.key, doneTask);
            taskIds.push(doneTask);
          } else {
            const detailRow = this.store.db
              .prepare("SELECT detail_json FROM mission_plan_applications WHERE cycle_id = ? AND kind = 'task' AND key = ?")
              .get(cycle.id, task.key) as { detail_json: string | null } | undefined;
            const detail = parseCheckpoint(detailRow?.detail_json ?? null);
            if (typeof detail?.["approval_id"] === "string") {
              taskApprovalByKey.set(task.key, detail["approval_id"]);
            }
          }
          continue;
        }
        if (!this.assertStillRunning(mission.id, cycle.id)) return;
        try {
          const resolvedDeps: string[] = [];
          for (const depKey of task.depends_on) {
            const depId = keyToTaskId.get(depKey);
            if (depId !== undefined) resolvedDeps.push(depId);
          }
          const deniedAssignee = task.assignee_key !== null && task.assignee_key !== undefined && deniedMemberKeys.has(task.assignee_key);
          const pendingAssignee = task.assignee_key !== null && task.assignee_key !== undefined && pendingMemberKeys.has(task.assignee_key);
          if (deniedAssignee) {
            policyDenied.push({ action: "task_create", key: task.key, reasons: [`指派的新成员 ${task.assignee_key} 已被策略拒绝`] });
            this.recordApplied(cycle.id, "task", task.key, null, { denied: true, reason: "assignee_denied" });
            continue;
          }
          if (taskVerdict.decision === "deny") {
            policyDenied.push({ action: "task_create", key: task.key, reasons: taskVerdict.reasons });
            this.recordApplied(cycle.id, "task", task.key, null, { denied: true });
            continue;
          }
          const taskBody = {
            title: task.title,
            description: task.evidence_sources.length > 0
              ? `${task.description}\n\n证据来源：${task.evidence_sources.join("；")}`
              : task.description,
            acceptance: task.acceptance ?? null,
            assignee_member_id: pendingAssignee ? null : (task.assignee_key ? keyToMemberId.get(task.assignee_key) ?? null : task.assignee_member_id ?? teamInfo.leadMemberId),
            priority: priorityToNumber(task.priority),
            depends_on: resolvedDeps,
            budget_tokens: task.budget_tokens ?? null,
            task_kind: task.task_kind,
            auto_dispatch: !pendingAssignee,
            ...(task.writable_scope !== undefined ? { writable_scope: task.writable_scope } : {}),
            ...(task.max_attempts !== undefined ? { max_attempts: task.max_attempts } : {}),
          };
          if (taskVerdict.decision === "requires_approval") {
            // 严格监督下建任务本身要批：任务不落库，进收件箱，批准后
            // 执行记录按这份参数真建（依赖的审批号一起存，批的时候
            // 再解析成真任务 id）。批哪件动哪件。
            const depApprovals = task.depends_on
              .map((depKey) => taskApprovalByKey.get(depKey))
              .filter((v): v is string => v !== undefined);
            const approval = this.store.transaction(() => { const approval = this.teams.requestApproval(teamInfo.team.id, "mission_task", teamInfo.leadMemberId,
              { mission_id: mission.id, cycle_id: cycle.id, key: task.key,
                task: taskBody as unknown as Record<string, unknown>,
                dep_approval_ids: depApprovals,
                blocked_reason: pendingAssignee ? `等新成员审批（${task.assignee_key}）；批了再指派` : null,
                feedback_ids: task.feedback_ids },
              `使命 lead 想建任务「${task.title}」（${taskVerdict.preset} 下建任务要审批，优先级 ${task.priority}${task.budget_tokens ? `，配额 ${task.budget_tokens} token` : ""}）：${task.description.slice(0, 300)}`);
              this.recordApplied(cycle.id, "task", task.key, null, { approval_id: approval.id, feedback_ids: task.feedback_ids }); return approval; });
            taskApprovalByKey.set(task.key, approval.id);
            policyApprovalIds.push(approval.id);
            appliedCounts.approvals += 1;
            continue;
          }
          const created = this.applyOnce(cycle.id, "task", task.key,
            () => this.teams.createTask(teamInfo.team.id, taskBody),
            (c) => ({ entityId: c.id, detail: { feedback_ids: task.feedback_ids } }));
          appliedCounts.tasks += 1;
          if (pendingAssignee) {
            this.store.updateTeamTask(created.id, { status: "blocked", status_reason: `等新成员审批（${task.assignee_key}）；批了再指派`, updated_at: this.now() });
          } else if (contract.resource_strategy === "lean" && budgetNow.soft_limit_reached && task.priority === "low") {
            // 精益不是标签：预算吃紧时低优先级真推迟，原因明写。
            this.store.updateTeamTask(created.id, { status: "blocked", status_reason: "精益策略：预算已过软上限，低优先级任务推迟", auto_dispatch: 0, updated_at: this.now() });
            appliedCounts.deferred += 1;
          }
          keyToTaskId.set(task.key, created.id);
          taskIds.push(created.id);
          this.service.appendEvent(
            mission.id,
            "task.assigned",
            {
              key: task.key,
              task_id: created.id,
              title: created.title,
              assignee_member_id: created.assignee_member_id,
              cycle_id: cycle.id,
            },
            { cycleId: cycle.id, taskId: created.id, agentId: lead.agent.id },
          );
        } catch (error) {
          this.finishFailure(
            mission.id,
            cycle.id,
            contract,
            "plan_apply_failed",
            errorMessage(error),
          );
          return;
        }
      }
      if (!this.assertStillRunning(mission.id, cycle.id)) return;

      // 反馈在写入 applied 检查点前标消费，消除崩溃窗口导致重复消费。
      for (const feedbackId of loopInput.feedbackIds) {
        this.store.updateFeedbackItem(feedbackId, { status: "consumed", consumed_cycle_id: cycle.id, consumed_at: this.now(), updated_at: this.now() });
      }
      // e. applied 检查点
      this.service.checkpointCycle(cycle.id, {
        phase: "applied",
        applied_at: this.now(),
        memory_entry_ids: memoryEntryIds,
        skipped_memory: skippedMemory,
        decision_ids: decisionIds,
        budget_decision_id: budgetDecisionId,
        task_ids: taskIds,
        task_keys: plan.tasks.map((task) => task.key),
        member_ids: [...keyToMemberId.values()],
        approval_ids: [...memberApprovalIds, ...rebindApprovalIds, ...policyApprovalIds],
        policy_denied: policyDenied,
        dissent: plan.dissent,
        alternatives: plan.alternatives,
      });
      appliedCounts.decisions = decisionIds.length;
      appliedCounts.memory = memoryEntryIds.length;
    }

    // 14. 目标评估与完成策略（确定性）。
    const nowIso = this.now();
    // B12：自报 complete 不算数，服务端核契约指标。没核过就进决策。
    const claimed = plan.complete === true || plan.assessment.status === "achieved";
    const metricCheck = verifyMetrics(contract, plan.assessment.metric_updates);
    const achieved = claimed && metricCheck.verified;
    const substantive = appliedCounts.tasks + appliedCounts.members + appliedCounts.decisions + appliedCounts.memory + appliedCounts.approvals > 0
      || plan.assessment.metric_updates.length > 0;
    const emptyStreak = substantive ? 0 : loopInput.emptyStreak + 1;
    const deadlineReached =
      contract.deadline !== null && Date.parse(contract.deadline) <= Date.parse(nowIso);
    const behind =
      !achieved &&
      (plan.assessment.status === "at_risk" || plan.assessment.status === "blocked");
    const completionPolicy = contract.completion_policy;
    let wake = computeNextWake(contract, Date.parse(nowIso), plan.next_wake_seconds);

    let outcome: string;
    if (claimed && !metricCheck.verified) {
      outcome = "target_unverified";
    } else if (achieved) {
      if (completionPolicy.on_target === "complete") outcome = "mission_completed";
      else if (completionPolicy.on_target === "maintain") outcome = "maintain";
      else outcome = "expand_decision";
    } else if (deadlineReached && completionPolicy.on_deadline === "request_extension") {
      outcome = "extension_decision";
    } else if (behind) {
      if (completionPolicy.on_behind === "replan") outcome = "replan";
      else if (completionPolicy.on_behind === "report") outcome = "report";
      else if (plan.budget_increase_request !== null || budgetDecisionId !== null) {
        outcome = "budget_request";
      } else {
        outcome = "report";
      }
    } else {
      outcome = "normal";
    }

    // 完成策略决策（目标达成待定扩展 / 到期申请延长）。
    const outcomeDecisionState: { ids: string[]; error: string | null } = {
      ids: [],
      error: null,
    };
    const createOutcomeDecision = (body: CreateDecisionBody): void => {
      try {
        const existingId = this.appliedEntity(cycle.id, "outcome_decision", outcome);
        if (existingId !== null) {
          if (existingId) outcomeDecisionState.ids.push(existingId);
          return;
        }
        const created = this.applyOnce(
          cycle.id,
          "outcome_decision",
          outcome,
          () => this.decisions.createDecision(mission.id, body),
          (c) => ({ entityId: c.id }),
        );
        outcomeDecisionState.ids.push(created.id);
      } catch (error) {
        outcomeDecisionState.error = errorMessage(error);
      }
    };
    if (outcome === "target_unverified") {
      createOutcomeDecision({
        kind: "approval",
        title: "lead 说目标达成了，但指标没核过",
        background: `${plan.summary}\n\n服务端核验：${metricCheck.detail}`,
        why_now: "自报完成不能自动结束使命；请你判是真做完了，还是让它继续",
        options: [
          { id: "continue", label: "继续推进", description: "指标没到就继续，下一周期带上你的决定", estimated_impact: null },
          { id: "complete", label: "我确认完成了", description: "你手动确认后在使命页结束", estimated_impact: null },
        ],
        recommended_option_id: "continue",
        risks: ["没核过就结束会把没做完的事归档"],
        reversibility: "reversible",
        cost_impact_tokens: null,
        requested_by_agent_id: lead.agent.id,
      });
    } else if (outcome === "expand_decision") {
      createOutcomeDecision({
        kind: "approval",
        title: "目标已达成：是否扩展目标或结束使命",
        background: plan.summary,
        why_now: "周期评估显示目标已达成",
        options: [
          { id: "complete", label: "结束使命", description: "归档/完成当前目标", estimated_impact: null },
          { id: "expand", label: "扩展目标", description: "在授权内提出新目标", estimated_impact: null },
        ],
        recommended_option_id: "complete",
        risks: [],
        reversibility: "reversible",
        cost_impact_tokens: null,
        requested_by_agent_id: lead.agent.id,
      });
    } else if (outcome === "extension_decision") {
      createOutcomeDecision({
        kind: "contract_change",
        title: "申请延长使命截止时间",
        background: plan.summary,
        why_now: "到达截止时间且目标未达成",
        options: [
          { id: "extend", label: "延长截止时间", description: "由用户设定新截止时间", estimated_impact: null },
          { id: "terminate", label: "结束使命", description: "按现状结束并归档", estimated_impact: null },
        ],
        recommended_option_id: "extend",
        risks: [],
        reversibility: "reversible",
        cost_impact_tokens: null,
        requested_by_agent_id: lead.agent.id,
      });
    }

    // B12 没收益就睡：空转翻倍降频，maintain 大幅降频，replan 尽快
    // 重跑。手动模式不排；等决策时不排，回复本身会触发（decisions）。
    const waitingApproval = outcome === "target_unverified" || outcome === "expand_decision" || outcome === "extension_decision";
    if (waitingApproval) {
      wake = { next: null, intervalSeconds: wake.intervalSeconds };
    } else if (wake.next !== null) {
      const nowMs = Date.parse(nowIso);
      const baseMs = Math.max(1000, Date.parse(wake.next) - nowMs);
      const maxMs = contract.wake_policy.max_next_wake_days * 86_400_000;
      let delayMs = baseMs;
      if (outcome === "replan") delayMs = Math.max(contract.wake_policy.min_cooldown_seconds, 1) * 1000;
      else if (outcome === "maintain") delayMs = baseMs * 4;
      else if (emptyStreak > 1) delayMs = baseMs * 2 ** Math.min(emptyStreak - 1, 4);
      wake = { next: new Date(nowMs + Math.min(delayMs, maxMs)).toISOString(), intervalSeconds: wake.intervalSeconds };
    }

    // B12 盲审节奏：lead 申请或到契约周期数就真跑，报告落盘后
    // 下一周期输入递给 lead。隔离不过/跑失败明说，不拖垮周期。
    let reviewNote: string | null = null;
    const completedCount = this.store.listMissionCycles(mission.id).filter((c) => c.status === "completed").length + 1;
    const dueReview = contract.fresh_eyes_every_cycles !== null && completedCount % contract.fresh_eyes_every_cycles === 0;
    if ((plan.request_fresh_eyes || dueReview) && outcome !== "mission_completed") {
      if (this.runReview === undefined) {
        reviewNote = "盲审没接线，这轮没跑";
      } else {
        try {
          const spec = this.leadSpec?.(mission.id) ?? { rehearsal: false };
          const review = await this.runReview(mission.id, {
            ...(spec.instance_id ? { instance_id: spec.instance_id } : {}),
            ...(spec.harness_id ? { harness_id: spec.harness_id } : {}),
            focus: plan.request_fresh_eyes ? "lead 主动申请的审查" : `契约节奏：第 ${completedCount} 个周期`,
          });
          reviewNote = `盲审 ${review.review_run.id} ${review.review_run.status}（${review.review_run.isolation.independent ? "独立审查" : "普通复核"}），发现下一周期递给 lead`;
        } catch (error) {
          reviewNote = `盲审没跑成：${errorMessage(error).slice(0, 300)}`;
        }
      }
      this.service.appendEvent(mission.id, "review.completed", { note: reviewNote }, { cycleId: cycle.id });
    }

    if (!this.assertStillRunning(mission.id, cycle.id)) return;
    const latestMissionAfterReview = this.store.getMission(mission.id);
    if (latestMissionAfterReview === undefined) return;
    mission = latestMissionAfterReview;
    const summary = `[${outcome}] ${plan.summary}${emptyStreak > 0 ? `（连着 ${emptyStreak} 个周期没实质进展，已降频休眠）` : ""}${reviewNote ? `；${reviewNote}` : ""}`.slice(0, 500);
    this.service.checkpointCycle(cycle.id, {
      phase: "assessed",
      outcome,
      achieved,
      behind,
      deadline_reached: deadlineReached,
      assessment: plan.assessment,
      substantive,
      empty_streak: emptyStreak,
      metric_verified: metricCheck.verified,
      metric_detail: metricCheck.detail,
      applied: appliedCounts,
      dissent: plan.dissent,
      alternatives: plan.alternatives,
      review_note: reviewNote,
      summary: plan.summary,
      next_wake_at: wake.next,
      ...(outcomeDecisionState.ids.length > 0 ? { decision_ids: outcomeDecisionState.ids } : {}),
      ...(outcomeDecisionState.error !== null
        ? { decision_error: outcomeDecisionState.error.slice(0, 300) }
        : {}),
    });

    if (outcome === "mission_completed") {
      this.service.completeCycle(cycle.id, { summary, nextWakeAt: null });
      this.service.completeMission(mission.id, { reason: "target_achieved" });
      return;
    }

    const policy = contract.wake_policy;
    if (policy.mode === "manual_only") {
      this.service.syncWakeSchedule(mission, true, null, null, policy.timezone);
    } else {
      this.service.syncWakeSchedule(mission, false, wake.next, wake.intervalSeconds, policy.timezone);
    }
    this.service.completeCycle(cycle.id, {
      summary,
      nextWakeAt: wake.next,
      ...(waitingApproval ? { missionStatus: "waiting_approval" as const } : {}),
    });
  }

  // ── 内部流程 helper ─────────────────────────────────────────────────

  private buildPrompt(input: {
    cycleInput: CycleInput;
    contract: MissionContract;
    mission: MissionRow;
    cycle: MissionCycleRow;
    trigger: TriggerEventRow;
    budgetView: ReturnType<MissionBudgetService["getView"]>;
    lastCycleSummary: string | null;
    pendingDecisionTitles: string[];
    teamMembers: Array<{
      member_id: string;
      name: string;
      role: string;
      harness_id: string;
      model: string | null;
    }>;
    memoryIndexText: string;
  }): string {
    const { contract, mission, cycle, trigger, budgetView } = input;
    const contractSummary = {
      title: contract.title,
      purpose: contract.purpose,
      objective: contract.objective,
      metrics: contract.metrics,
      deadline: contract.deadline,
      scope: contract.scope,
      non_goals: contract.non_goals,
      completion_policy: contract.completion_policy,
      decision_authority: contract.decision_authority,
      behavior_tendency: contract.behavior_tendency,
      resource_strategy: contract.resource_strategy,
      wake_policy: contract.wake_policy,
      stop_conditions: contract.stop_conditions,
      autonomous_decisions: contract.autonomous_decisions,
      must_ask_user: contract.must_ask_user,
      max_team_members: contract.max_team_members,
      allow_autonomous_rebind: contract.allow_autonomous_rebind,
      fresh_eyes_every_cycles: contract.fresh_eyes_every_cycles,
    };
    const budgetSummary = {
      strategy: budgetView.strategy,
      period: budgetView.pool?.period ?? null,
      hard_limit_tokens: budgetView.hard_limit_tokens,
      soft_limit_tokens: budgetView.soft_limit_tokens,
      used_tokens: budgetView.used_tokens,
      reserved_tokens: budgetView.reserved_tokens,
      available_tokens: budgetView.available_tokens,
      soft_limit_reached: budgetView.soft_limit_reached,
      hard_limit_reached: budgetView.hard_limit_reached,
    };
    const pendingLines =
      input.pendingDecisionTitles.length > 0
        ? input.pendingDecisionTitles.map((title) => `- ${title}`).join("\n")
        : "（无）";
    const lines: string[] = [
      LEAD_PLAN_MARKER,
      "你是使命主控 Agent（lead 本人）。下面是服务端从账本拼的真实状态：任务结果、成员回复、审查发现、用户决定全文、新反馈和真实消耗。先读完再规划，别重复派已经做完或被用户拒绝过的活。",
      "规划回合有工具：记忆正文用 nexus_memory.search/read 按需读，团队工具能看任务细节。结构化计划是这轮的产物，不是你唯一能做的动作。但别在规划轮里自己写文件或跑要审批的命令——活派给任务，规划轮卡在审批上整个周期就废了。",
      "",
      "## 使命契约",
      JSON.stringify(contractSummary),
      "",
      "## 当前周期",
      `mission_id: ${mission.id}`,
      `cycle_no: ${cycle.cycle_no}`,
      `trigger: kind=${trigger.kind} source=${trigger.source}`,
      "",
      "## 预算摘要",
      JSON.stringify(budgetSummary),
      "",
      "## 团队成员",
      JSON.stringify(input.teamMembers),
      "",
      ...input.cycleInput.sections,
      "",
      "## 使命记忆索引",
      input.memoryIndexText.length > 0 ? input.memoryIndexText : "（暂无）",
      "",
      "## 输出要求",
      "聊几句可以，最后必须给一个 ```json 代码块，严格符合 leadCyclePlanSchema，未知字段会被拒绝：",
      '{ "schema_version": 1, "summary": "...", "assessment": { "status": "on_track|at_risk|achieved|blocked", "progress_note": "...", "metric_updates": [{ "name": "契约指标名", "current": "当前值" }] }, "new_members": [{ "key": "m1", "name": "...", "brief": "负责什么、为什么需要", "instance_id": "可选", "harness_id": "可选，不写继承你", "model": null, "effort": null, "permission_mode": null }], "rebind_requests": [{ "member_id": "...", "harness_id": "...", "model": null, "reason": "..." }], "tasks": [{ "key": "t1", "title": "...", "description": "...", "acceptance": "怎么算做完", "priority": "low|medium|high|critical", "depends_on": [], "assignee_member_id": null, "assignee_key": "m1", "budget_tokens": 50000, "evidence_sources": ["重要任务必填：依据哪来的"], "task_kind": "work|exploration", "feedback_ids": [] }], "decisions": [], "budget_increase_request": null, "memory_updates": [{ "type": "project", "title": "...", "summary": "...", "body_md": "...", "tags": [] }], "dissent": ["反对意见，没有就空"], "alternatives": ["被否掉的方案和理由"], "request_fresh_eyes": false, "next_wake_seconds": null, "complete": false }',
      "decisions 每条：{kind:\"approval|budget_increase|contract_change|policy_change|release|other\",title,background,why_now,options:[{id,label,description,estimated_impact:null}],recommended_option_id,risks:[],reversibility:\"reversible\",cost_impact_tokens:null,expires_at:null}。必须等用户的事写 decisions，不许先斩后奏。",
      "新成员在授权和成员上限内直接生效，超出进审批收件箱（派给它的任务先挂着）。换绑默认进审批。任务配额总和不许超过可用额度。complete=true 或 achieved 时服务端会核契约指标——指标没到或没报，使命不会完成，会进决策让用户判。没什么值得做的就交空任务计划并说明建议睡多久，没收益就睡是对的。",
      "不要输出任何密钥或凭据。",
    ];
    return lines.join("\n");
  }

  /** 轮询轮次终态；超时取消会话并返回 timedOut（由调用方按失败路径结算）。 */
  private async awaitTurn(sessionId: string, turnId: string): Promise<AwaitTurnResult> {
    let deadline = Date.now() + this.turnTimeoutMs;
    for (;;) {
      const turn = this.store.getTurn(turnId);
      // 第六阶段真测撞出来的：等工具审批不是轮次结束。以前 lead 一
      // 伸手要审批，周期就被判 failed（"lead turn waiting_approval"），
      // 用户批了也白批。团队 worker 在 B67 修过同款，使命这边漏了。
      // 等审批期间暂停计时，审批自己的有效期会兜底。
      if (turn?.status === "waiting_approval") deadline += this.pollIntervalMs;
      else if (turn !== undefined && turn.status !== "running") {
        return { timedOut: false, turn };
      }
      if (Date.now() >= deadline) {
        try {
          await this.runtime.cancel(sessionId);
        } catch {
          // 轮次可能刚好结束；取消失败不掩盖超时。
        }
        return { timedOut: true, turn: this.store.getTurn(turnId) ?? null };
      }
      await sleep(this.pollIntervalMs);
    }
  }

  /** 从尾部倒序分页收集本轮 assistant 文本（item.text.delta），不受会话总长度 20000 条限制。 */
  private async collectTurnText(sessionId: string, turnId: string): Promise<string> {
    const chunks: string[] = [];
    let beforeSeq: number | undefined;
    let sawTurn = false;
    for (let pageNo = 0; pageNo < 200; pageNo += 1) {
      const page = this.runtime.eventsPage(0, 1000, sessionId, beforeSeq === undefined ? { tail: true } : { beforeSeq });
      if (page.events.length === 0) break;
      let pageHasTurn = false;
      let pageText = "";
      for (const event of page.events) {
        if (event.turn_id !== turnId) continue;
        pageHasTurn = true;
        if (event.type === "item.text.delta") pageText += String(event.data["delta"] ?? "");
      }
      if (pageHasTurn) {
        sawTurn = true;
        if (pageText !== "") chunks.push(pageText);
      } else if (sawTurn) {
        break;
      }
      if (!page.has_more || page.first_seq === null) break;
      beforeSeq = page.first_seq;
    }
    return chunks.reverse().join("");
  }

  private assertStillRunning(missionId: string, cycleId: string): boolean {
    const mission = this.store.getMission(missionId);
    const cycle = this.store.getMissionCycle(cycleId);
    if (mission === undefined || cycle === undefined) return false;
    if (STOP_STATES.includes(mission.status)) return false;
    return cycle.status === "running";
  }

  private settleReserve(
    missionId: string,
    entryId: string,
    usageTokens: number | null,
    source: "provider" | "estimate" | "simulated" | "unknown",
  ): void {
    this.budget.settle(
      missionId,
      entryId,
      usageTokens !== null ? { tokens: usageTokens, source } : { source: "unknown" },
    );
  }

  /** 上游配额耗尽：使命 budget_blocked + budget.exhausted，周期 failed（不排下次唤醒）。 */
  private failUpstreamQuota(
    missionId: string,
    cycleId: string,
    leadAgentId: string,
    message: string,
  ): void {
    const mission = this.store.getMission(missionId);
    const cycle = this.store.getMissionCycle(cycleId);
    if (mission === undefined || cycle === undefined) return;
    if (STOP_STATES.includes(mission.status) || cycle.status !== "running") return;
    this.budget.markUpstreamExhausted(missionId, {
      message,
      agentId: leadAgentId,
      cycleId,
    });
    this.service.failCycle(cycleId, {
      reason: "upstream_quota",
      summary: message,
      missionStatus: "budget_blocked",
      nextWakeAt: null,
    });
  }

  /** 失败路径统一收口：先按契约同步下次唤醒，再 failCycle（停止态不写事件）。 */
  private finishFailure(
    missionId: string,
    cycleId: string,
    contract: MissionContract,
    reason: string,
    message: string | null,
    missionStatus: MissionStatus = "sleeping",
  ): void {
    const mission = this.store.getMission(missionId);
    const cycle = this.store.getMissionCycle(cycleId);
    if (mission === undefined || cycle === undefined) return;
    if (STOP_STATES.includes(mission.status)) return;
    if (cycle.status !== "running") return;

    const wake = computeNextWake(contract, Date.parse(this.now()), null);
    const policy = contract.wake_policy;
    if (policy.mode === "manual_only") {
      this.service.syncWakeSchedule(mission, true, null, null, policy.timezone);
    } else if (missionStatus !== "budget_blocked") {
      this.service.syncWakeSchedule(mission, false, wake.next, wake.intervalSeconds, policy.timezone);
    }
    this.service.failCycle(cycleId, {
      reason,
      ...(message !== null ? { summary: message.slice(0, 300) } : {}),
      missionStatus,
      nextWakeAt: missionStatus === "budget_blocked" ? null : wake.next,
    });
  }
}
