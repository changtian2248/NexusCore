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
import type { SessionRuntime } from "../runtime.js";
import type { TeamService } from "../teams/service.js";
import type { AgentService } from "./agents.js";
import type { MissionBudgetService } from "./budget.js";
import type { DecisionService } from "./decisions.js";
import type { MissionService } from "./service.js";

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
}

const DEFAULT_LEAD_PLAN_RESERVE_TOKENS = 200_000;
const DEFAULT_TURN_TIMEOUT_MS = 600_000;
const DEFAULT_POLL_INTERVAL_MS = 20;
/** 已停止/终态使命：执行器不再写入计划结果。 */
const STOP_STATES: readonly string[] = ["paused", "archived", "completed"];
const USAGE_COMPONENT_KEYS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "reasoning_tokens",
] as const;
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

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 解析 turn.usage_json：total_tokens 优先，否则已知分量求和；全未知 → null。 */
export function usageTotalTokens(usageJson: string | null): number | null {
  if (usageJson === null || usageJson === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(usageJson);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const usage = parsed as Record<string, unknown>;
  const total = finiteNumber(usage["total_tokens"]);
  if (total !== null) return total;
  let sum = 0;
  let known = false;
  for (const key of USAGE_COMPONENT_KEYS) {
    const value = finiteNumber(usage[key]);
    if (value !== null) {
      sum += value;
      known = true;
    }
  }
  return known ? sum : null;
}

/** A1：用量来源照 usage_json 原样带进台账。有数字不等于官方用量，mock 的数字就是 simulated。 */
export function usageSourceOf(
  usageJson: string | null,
): "provider" | "estimate" | "simulated" | "unknown" {
  if (usageJson === null || usageJson === "") return "unknown";
  try {
    const parsed = JSON.parse(usageJson) as { source?: unknown };
    return parsed.source === "provider" || parsed.source === "estimate" || parsed.source === "simulated"
      ? parsed.source
      : "unknown";
  } catch {
    return "unknown";
  }
}

/** 取最后一个 ```json / ``` 代码块内容；否则整段 trim；随后 JSON.parse。 */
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
  if (code === ERROR_CODES.HARNESS_BLOCKED) return true;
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
export function validatePlan(plan: LeadCyclePlan, members: TeamMember[]): string[] {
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
        leadSessionId: lead.binding.session_id,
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
    const prompt = this.buildPrompt({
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
      posted = await this.runtime.postMessage(leadSessionId, prompt);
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

    const text = await this.collectTurnText(leadSessionId, posted.turn_id);

    // 9. 解析计划（JSON 围栏 → schema）。
    let plan: LeadCyclePlan;
    try {
      plan = leadCyclePlanSchema.parse(extractJsonValue(text));
    } catch (error) {
      this.finishFailure(mission.id, cycle.id, contract, "lead_plan_invalid", errorMessage(error));
      return;
    }

    // 10. 语义校验。
    const planErrors = validatePlan(plan, teamDetail.members);
    if (planErrors.length > 0) {
      this.finishFailure(
        mission.id,
        cycle.id,
        contract,
        "lead_plan_invalid",
        planErrors.join("; "),
      );
      return;
    }

    // 11. planned 检查点。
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

    // 12/13. 应用计划（已 applied 的周期只做收尾，不重复创建实体）。
    let budgetDecisionId: string | null =
      alreadyApplied && typeof cpBefore?.["budget_decision_id"] === "string"
        ? (cpBefore["budget_decision_id"] as string)
        : null;

    if (!alreadyApplied) {
      const memoryEntryIds: string[] = [];
      const skippedMemory: Array<{ index: number; title: string; code: string }> = [];

      // a. memory_updates
      for (let i = 0; i < plan.memory_updates.length; i += 1) {
        if (!this.assertStillRunning(mission.id, cycle.id)) return;
        const update = plan.memory_updates[i]!;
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

      // b. budget_increase_request
      if (plan.budget_increase_request !== null) {
        try {
          const decision = this.budget.requestIncrease(mission.id, {
            amount_tokens: plan.budget_increase_request.amount_tokens,
            reason: plan.budget_increase_request.reason,
          });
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

      // c. decisions
      const decisionIds: string[] = [];
      for (const decisionBody of plan.decisions) {
        if (!this.assertStillRunning(mission.id, cycle.id)) return;
        try {
          if (decisionBody.kind === "budget_increase") {
            const requested =
              decisionBody.cost_impact_tokens !== undefined &&
              decisionBody.cost_impact_tokens !== null &&
              decisionBody.cost_impact_tokens > 0
                ? decisionBody.cost_impact_tokens
                : 1;
            const created = this.budget.requestIncrease(mission.id, {
              amount_tokens: requested,
              reason: decisionBody.background,
            });
            decisionIds.push(created.id);
          } else {
            const created = this.decisions.createDecision(mission.id, {
              ...decisionBody,
              requested_by_agent_id: lead.agent.id,
            });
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

      // d. tasks（团队任务板；依赖按已创建 taskId 解析）
      const keyToTaskId = new Map<string, string>();
      const taskIds: string[] = [];
      for (const task of plan.tasks) {
        if (!this.assertStillRunning(mission.id, cycle.id)) return;
        try {
          const resolvedDeps: string[] = [];
          for (const depKey of task.depends_on) {
            const depId = keyToTaskId.get(depKey);
            if (depId !== undefined) resolvedDeps.push(depId);
          }
          const created = this.teams.createTask(teamInfo.team.id, {
            title: task.title,
            description: task.description,
            acceptance: task.acceptance ?? null,
            assignee_member_id: task.assignee_member_id ?? teamInfo.leadMemberId,
            priority: priorityToNumber(task.priority),
            depends_on: resolvedDeps,
            ...(task.writable_scope !== undefined ? { writable_scope: task.writable_scope } : {}),
            ...(task.max_attempts !== undefined ? { max_attempts: task.max_attempts } : {}),
          });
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
      });
    }

    // 14. 目标评估与完成策略（确定性）。
    const nowIso = this.now();
    const achieved = plan.complete === true || plan.assessment.status === "achieved";
    const deadlineReached =
      contract.deadline !== null && Date.parse(contract.deadline) <= Date.parse(nowIso);
    const behind =
      !achieved &&
      (plan.assessment.status === "at_risk" || plan.assessment.status === "blocked");
    const completionPolicy = contract.completion_policy;
    const wake = computeNextWake(contract, Date.parse(nowIso), plan.next_wake_seconds);

    let outcome: string;
    if (achieved) {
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
        const created = this.decisions.createDecision(mission.id, body);
        outcomeDecisionState.ids.push(created.id);
      } catch (error) {
        outcomeDecisionState.error = errorMessage(error);
      }
    };
    if (outcome === "expand_decision") {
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

    const summary = `[${outcome}] ${plan.summary}`.slice(0, 500);
    this.service.checkpointCycle(cycle.id, {
      phase: "assessed",
      outcome,
      achieved,
      behind,
      deadline_reached: deadlineReached,
      assessment: plan.assessment,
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
    this.service.completeCycle(cycle.id, { summary, nextWakeAt: wake.next });
  }

  // ── 内部流程 helper ─────────────────────────────────────────────────

  private buildPrompt(input: {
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
      "你是使命主控 Agent。请根据以下上下文输出本周期（cycle）的结构化规划。",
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
      "## 上一已完成周期摘要",
      input.lastCycleSummary ?? "（无）",
      "",
      `## 待处理决策（${input.pendingDecisionTitles.length}）`,
      pendingLines,
      "",
      "## 团队成员",
      JSON.stringify(input.teamMembers),
      "",
      "## 使命记忆索引",
      input.memoryIndexText.length > 0 ? input.memoryIndexText : "（暂无）",
      "",
      "## 输出要求",
      "只输出一个 ```json 代码块，不要输出其它内容。JSON 必须严格符合 leadCyclePlanSchema，未知字段会被拒绝：",
      '{ "schema_version": 1, "summary": "...", "assessment": { "status": "on_track | at_risk | achieved | blocked", "progress_note": "...", "metric_updates": [ { "name": "...", "current": "..." } ] }, "tasks": [ { "key": "...", "title": "...", "description": "...", "acceptance": null, "priority": "low | medium | high | critical", "depends_on": ["..."], "assignee_member_id": null, "writable_scope": null, "max_attempts": 3 } ], "decisions": [ { "kind": "approval | budget_increase | contract_change | policy_change | release | other", "title": "...", "background": "...", "why_now": "...", "options": [ { "id": "...", "label": "...", "description": "...", "estimated_impact": null } ], "recommended_option_id": null, "risks": [], "reversibility": "reversible | partial | irreversible | unknown", "cost_impact_tokens": null, "expires_at": null } ], "budget_increase_request": { "amount_tokens": 1000, "reason": "..." }, "memory_updates": [ { "type": "user | feedback | project | reference", "title": "...", "summary": "...", "body_md": "...", "tags": [], "experience": null } ], "next_wake_seconds": null, "complete": false }',
      "必填：schema_version（固定为 1）、summary、assessment{status,progress_note}；可选：tasks[key,title,description,acceptance,priority,depends_on,assignee_member_id,writable_scope,max_attempts]、decisions[kind,title,background,why_now,options[{id,label,description,estimated_impact}],recommended_option_id,risks,reversibility,cost_impact_tokens,expires_at]、budget_increase_request{amount_tokens,reason}|null、memory_updates[type,title,summary,body_md,tags,experience]、next_wake_seconds、complete。",
      "不要输出任何密钥或凭据。",
    ];
    return lines.join("\n");
  }

  /** 轮询轮次终态；超时取消会话并返回 timedOut（由调用方按失败路径结算）。 */
  private async awaitTurn(sessionId: string, turnId: string): Promise<AwaitTurnResult> {
    const deadline = Date.now() + this.turnTimeoutMs;
    for (;;) {
      const turn = this.store.getTurn(turnId);
      if (turn !== undefined && turn.status !== "running") {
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

  /** 分页收集本轮 assistant 文本（item.text.delta，最多 20 页）。 */
  private async collectTurnText(sessionId: string, turnId: string): Promise<string> {
    let text = "";
    let afterSeq = 0;
    for (let pageNo = 0; pageNo < 20; pageNo += 1) {
      const page = this.runtime.eventsPage(afterSeq, 1000, sessionId);
      for (const event of page.events) {
        afterSeq = Math.max(afterSeq, event.seq);
        if (event.type !== "item.text.delta" || event.turn_id !== turnId) continue;
        text += String(event.data["delta"] ?? "");
      }
      if (!page.has_more || page.events.length === 0) break;
    }
    return text;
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
