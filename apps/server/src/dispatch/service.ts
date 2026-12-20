// M4-BE-03a：派单服务（推荐 + 团队策略读写）；自动派单/重派在 M4-BE-03b。
import {
  DEFAULT_SOFT_RATIO,
  DEFAULT_TEAM_HARD_CAP_TOKENS,
  DEFAULT_UNKNOWN_RESERVE_TOKENS,
  DISPATCH_STRATEGIES,
  ERROR_CODES,
  ISOLATION_MODES,
  capabilitySatisfied,
  dispatchWeightsSchema,
  honestStateOf,
  profileComboKey,
  type CapabilityProfile,
  type DispatchBlocker,
  type DispatchBudgetSummary,
  type DispatchCandidate,
  type DispatchDecision,
  type DispatchRecord,
  type DispatchRecommendBody,
  type DispatchStrategy,
  type HarnessDescriptor,
  type PatchTeamPolicyBody,
  type ProfileKeyParts,
  type ReassignTeamTaskBody,
  type TeamPolicy,
  type TeamTask,
  type TeamTaskStatus,
} from "@nexuscore/contracts";
import type { Store, TeamMemberRow, TeamPolicyRow, TeamRow, TeamTaskRow } from "../db.js";
import { HttpError } from "../errors.js";
import type { ProfileService } from "../profiles/service.js";
import { consumedAttempts, deriveInitialStatus } from "../teams/board.js";
import { taskView, type TeamService } from "../teams/service.js";
import { BudgetGate } from "../budget/gate.js";
import { periodWindow, usageInScope } from "../budget/ledger.js";
import { compareDispatchCandidates, estimateReserve, scoreProfile, weightsFor } from "./engine.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";

/** 派单只需要「列出 harness 描述符」；SessionRuntime 满足。 */
export interface DispatchRuntimePort {
  listHarnesses(): Promise<HarnessDescriptor[]>;
}

export interface DispatchServiceOptions {
  store: Store;
  runtime: DispatchRuntimePort;
  profiles: ProfileService;
  /** 本单暂不使用，留给 03b。 */
  service?: TeamService;
  now?: () => string;
  newId?: () => string;
}

/** 接线用：只暴露可注入的时钟与 id 生成器。 */
export type DispatchWiringOptions = Pick<DispatchServiceOptions, "now" | "newId">;

const isStrategy = (value: string): value is DispatchStrategy =>
  (DISPATCH_STRATEGIES as readonly string[]).includes(value);

const isIsolationMode = (value: string): value is (typeof ISOLATION_MODES)[number] =>
  (ISOLATION_MODES as readonly string[]).includes(value);

export class DispatchService {
  private readonly store: Store;
  private readonly runtime: DispatchRuntimePort;
  private readonly profiles: ProfileService;
  /** 本单暂不使用，留给 03b。 */
  readonly service: TeamService | undefined;
  readonly newId: (() => string) | undefined;
  private readonly now: () => string;

  constructor(options: DispatchServiceOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.profiles = options.profiles;
    this.service = options.service;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId;
  }

  private requireTeam(teamId: string): TeamRow {
    const team = this.store.getTeam(teamId);
    if (!team) {
      throw new HttpError(ERROR_CODES.TEAM_NOT_FOUND, loc("团队不存在", "Team doesn't exist"), loc("检查 team id", "Check the team id"), { team_id: teamId });
    }
    return team;
  }

  private rowToPolicy(teamId: string, row: TeamPolicyRow): TeamPolicy {
    let weights: TeamPolicy["weights"] = null;
    if (typeof row.weights_json === "string") {
      try {
        const parsed = dispatchWeightsSchema.safeParse(JSON.parse(row.weights_json));
        weights = parsed.success ? parsed.data : null;
      } catch {
        weights = null;
      }
    }
    return {
      team_id: teamId,
      strategy: isStrategy(row.strategy) ? row.strategy : "balanced",
      weights,
      default_auto_dispatch: row.default_auto_dispatch === 1,
      isolation_mode: isIsolationMode(row.isolation_mode) ? row.isolation_mode : "auto",
      auto_merge: row.auto_merge === 1,
      updated_at: row.updated_at,
    };
  }

  /** 团队策略；无记录时返回默认视图（不写库）。 */
  getPolicy(teamId: string): TeamPolicy {
    const team = this.requireTeam(teamId);
    const row = this.store.getTeamPolicy(teamId);
    if (!row) {
      return {
        team_id: teamId,
        strategy: "balanced",
        weights: null,
        default_auto_dispatch: false,
        isolation_mode: "auto",
        // A7 联动：以前默认自动合并，等于没问过人就把团队成果合进主干。
        // 默认关，想开是用户的显式选择（团队分册接合并审批条目）。
        auto_merge: false,
        updated_at: team.created_at,
      };
    }
    return this.rowToPolicy(teamId, row);
  }

  /** 合并式更新团队策略；未传字段保留，weights 传 null 表示清空。 */
  patchPolicy(teamId: string, body: PatchTeamPolicyBody): TeamPolicy {
    this.requireTeam(teamId);
    // B6：shared 是所有人直接写主工作区、没有隔离。选它必须明着
    // 确认，不许一个下拉框误触就把 worktree 保护关了。
    if (body.isolation_mode === "shared" && body.no_isolation_ack !== true) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("shared 表示没有隔离：所有成员直接写主工作区，并行写入会互相覆盖", "shared means no isolation: every member writes straight into the main workspace, and parallel writes overwrite each other"),
        loc("确认要这样就带上 no_isolation_ack: true", "Pass no_isolation_ack: true if you really mean it"),
      );
    }
    const existing = this.store.getTeamPolicy(teamId);
    let weightsJson: string | null = existing ? existing.weights_json : null;
    if (body.weights !== undefined) {
      weightsJson = body.weights === null ? null : JSON.stringify(body.weights);
    }
    const row: TeamPolicyRow = {
      team_id: teamId,
      strategy: body.strategy ?? existing?.strategy ?? "balanced",
      weights_json: weightsJson,
      default_auto_dispatch:
        body.default_auto_dispatch !== undefined
          ? body.default_auto_dispatch
            ? 1
            : 0
          : (existing?.default_auto_dispatch ?? 0),
      isolation_mode: body.isolation_mode ?? existing?.isolation_mode ?? "auto",
      auto_merge:
        body.auto_merge !== undefined ? (body.auto_merge ? 1 : 0) : (existing?.auto_merge ?? 0),
      updated_at: this.now(),
    };
    this.store.upsertTeamPolicy(row);
    return this.getPolicy(teamId);
  }

  /** 纯计算：约束筛选 → 策略加权排序 → 推荐/排除理由；不落库、不分配。 */
  async recommend(body: DispatchRecommendBody): Promise<DispatchDecision> {
    const teamId = body.team_id;
    this.requireTeam(teamId);

    let task: TeamTaskRow | undefined;
    let taskKind: string | null = body.task_kind ?? null;
    if (body.task_id) {
      task = this.store.getTeamTask(body.task_id);
      if (!task || task.team_id !== teamId) {
        throw new HttpError(
          ERROR_CODES.TEAM_TASK_NOT_FOUND,
          loc("任务不存在", "Task doesn't exist"),
          loc("检查 task id 与所属团队", "Check the task id and which team it belongs to"),
          { task_id: body.task_id },
        );
      }
      taskKind = body.task_kind ?? task.title;
    }

    const policy = this.getPolicy(teamId);
    const strategy: DispatchStrategy = body.strategy ?? policy.strategy;
    const weights = weightsFor(strategy, policy.weights);

    const members = this.store.listTeamMembers(teamId);
    const rawLockedId = task?.assignee_member_id ?? null;
    const lockedId =
      rawLockedId !== null && members.some((member) => member.id === rawLockedId) ? rawLockedId : null;

    const descriptors = await this.runtime.listHarnesses();
    const descriptorById = new Map<string, HarnessDescriptor>();
    for (const descriptor of descriptors) descriptorById.set(descriptor.id, descriptor);

    // 保证画像存在，再一次性取带观测的视图。
    const rows: { member: TeamMemberRow; parts: ProfileKeyParts; key: string; rowId: string }[] = [];
    for (const member of members) {
      const parts: ProfileKeyParts = {
        harness_id: member.harness_id,
        harness_slot: member.harness_slot,
        harness_profile: member.harness_profile,
        provider: null,
        model: member.model,
        effort: member.effort,
      };
      const row = this.profiles.ensureProfile(parts);
      rows.push({ member, parts, key: profileComboKey(parts), rowId: row.id });
    }
    const profileByKey = new Map<string, CapabilityProfile>();
    for (const view of this.profiles.listProfiles({ includeObserved: true })) {
      profileByKey.set(view.key, view);
    }

    // B2/B3：预算读全局账本（带团队周期），阻塞判断问同一道闸的只读预检。
    // 旧版直接汇总投影表且只看团队，使命池已经满了推荐面还说能派。
    const budgetRow = this.store.getTeamBudget(teamId);
    const unknownReserveTokens = budgetRow?.unknown_reserve_tokens ?? DEFAULT_UNKNOWN_RESERVE_TOKENS;
    const hardCap: number | null = budgetRow ? budgetRow.hard_cap_tokens : DEFAULT_TEAM_HARD_CAP_TOKENS;
    const softCap: number | null = budgetRow
      ? (budgetRow.soft_cap_tokens ??
        (hardCap != null ? Math.floor(hardCap * DEFAULT_SOFT_RATIO) : null))
      : Math.floor(DEFAULT_TEAM_HARD_CAP_TOKENS * DEFAULT_SOFT_RATIO);
    const window = periodWindow(budgetRow?.period ?? "none", this.now());
    const scope = usageInScope(this.store, {
      teamId,
      from: window.start, to: window.end, legacy: "team",
    });
    const used = scope.used;
    const reserved = scope.reserved;
    const gate = new BudgetGate(this.store, { now: this.now });
    const available: number | null = hardCap === null ? null : Math.max(0, hardCap - used - reserved);

    const excludedIds = new Set(body.exclude_member_ids ?? []);
    const candidates: DispatchCandidate[] = [];
    for (const { member, key, rowId } of rows) {
      const view = profileByKey.get(key) ?? this.profiles.getProfile(rowId);
      const subjective = view.subjective;
      const observed = view.observed;
      const estimate = estimateReserve(observed, unknownReserveTokens);
      const scored = scoreProfile({ subjective, weights, strategy, taskKind });
      const reasons = [...scored.reasons];

      const blockers: DispatchBlocker[] = [];
      const warnings: string[] = [];
      if (excludedIds.has(member.id)) {
        blockers.push({ code: "excluded", message: localized(loc("请求排除了该成员", "The request excluded this member")) });
      }
      if (lockedId !== null && member.id !== lockedId) {
        blockers.push({ code: "task_locked", message: localized(loc("任务已锁定给其他成员", "The task is locked to another member")) });
      }
      if (strategy === "manual" && lockedId === null) {
        blockers.push({ code: "manual", message: localized(loc("手动策略仅支持用户指定的成员", "The manual strategy supports only members you name")) });
      }
      if (member.status !== "idle") {
        blockers.push({ code: "member_unavailable", message: localized(loc(`成员当前不可用（${member.status}）`, `The member isn't available right now (${member.status})`)) });
      }
      const descriptor = descriptorById.get(member.harness_id);
      if (!descriptor) {
        blockers.push({ code: "harness_not_ready", message: localized(loc(`执行器 ${member.harness_id} 未注册`, `Executor ${member.harness_id} isn't registered`)) });
      } else {
        // A1：调度只认能力矩阵声明。跑不了的阻塞；未验证/模拟能派，但警告必须跟着候选走；
        // 任务点名要的能力，默认只有 verified 算满足，用户显式放行才算，并留警告。
        const honest = honestStateOf(descriptor);
        if (!honest.runnable) {
          const reason = descriptor.unavailable_reason ? `（${descriptor.unavailable_reason}）` : "";
          blockers.push({
            code: "harness_not_ready",
            message: localized(loc(`执行器 ${member.harness_id} 不可用：${descriptor.availability}${reason}`, `Executor ${member.harness_id} isn't available: ${descriptor.availability}${reason}`)),
          });
        }
        if (honest.simulated) {
          warnings.push(localized(loc("模拟执行器：派给它只会得到本地编的输出，不是真实工作结果", "Simulated executor: dispatching to it gets locally made-up output only, not real work")));
        } else if (honest.verification.level !== "e2e_verified") {
          warnings.push(
            honest.verification.level === "probe_passed"
              ? localized(loc(`执行器 ${member.harness_id} 只过零成本探针，真实调用未验证`, `Executor ${member.harness_id} passed zero-cost probes only; real calls are unverified`))
              : localized(loc(`执行器 ${member.harness_id} 未真测过，这次派单的结果别当成已验收`, `Executor ${member.harness_id} hasn't been run for real, so don't treat this dispatch's result as accepted`)),
          );
        }
        if (honest.run_warning !== null && honest.install_state === "installed_unconfigured") {
          warnings.push(honest.run_warning);
        }
        for (const key of body.required_capabilities ?? []) {
          const check = capabilitySatisfied(
            honest.capability_claims,
            key,
            body.allow_unverified_capabilities === true,
          );
          if (!check.satisfied) {
            blockers.push({
              code: "capability_unverified",
              message: localized(loc(`执行器 ${member.harness_id} 的${check.warning ?? `能力 ${key} 不满足`}`, `Executor ${member.harness_id}: ${check.warning ?? `capability ${key} isn't satisfied`}`)),
            });
          } else if (check.warning !== null) {
            warnings.push(check.warning);
          }
        }
      }
      const denial = gate.preview(member.session_id, {
        entry: "team_task", teamId, memberId: member.id,
        estimatedTokens: estimate.reserved_tokens,
      });
      const budgetBlocked = denial !== null;
      if (denial !== null) {
        blockers.push({ code: "budget_exceeded", message: denial.message });
      }

      if (estimate.unknown_usage) {
        reasons.push(localized(loc(`无历史观测：按未知用量保守预留 ${estimate.reserved_tokens} token`, `No historical observations: reserving ${estimate.reserved_tokens} tokens conservatively as unknown usage`)));
      } else {
        reasons.push(
          localized(loc(`按历史平均 ${observed.avg_tokens} token 的 1.5 倍预留 ${estimate.reserved_tokens} token`, `Reserving ${estimate.reserved_tokens} tokens at 1.5 times the historical average of ${observed.avg_tokens} tokens`)),
        );
      }
      if (!budgetBlocked) {
        reasons.push(hardCap === null ? localized(loc("未设置硬上限", "No hard limit set")) : localized(loc(`预算可用（剩余 ${available} token）`, `Budget available (${available} tokens remaining)`)));
      }

      candidates.push({
        member_id: member.id,
        name: member.name,
        role: member.role === "lead" ? "lead" : "member",
        harness_id: member.harness_id,
        harness_slot: member.harness_slot,
        harness_profile: member.harness_profile,
        model: member.model,
        effort: member.effort,
        permission_mode: member.permission_mode,
        profile_key: view.key,
        score: scored.score,
        feasible: blockers.length === 0,
        reasons,
        blockers,
        warnings,
        estimated: estimate,
      });
    }

    const feasible = candidates.filter((c) => c.feasible).sort(compareDispatchCandidates);
    const excluded = candidates.filter((c) => !c.feasible).sort(compareDispatchCandidates);
    const recommended = feasible[0] ?? null;

    const budget: DispatchBudgetSummary = {
      hard_cap_tokens: hardCap,
      soft_cap_tokens: softCap,
      used_tokens: used,
      reserved_tokens: reserved,
      available_tokens: available,
      would_reserve_tokens: recommended?.estimated.reserved_tokens ?? 0,
      allowed: recommended !== null,
      reason:
        recommended !== null
          ? null
          : (excluded[0]?.blockers[0]?.message ?? localized(loc("没有可派单的候选成员", "There's no candidate member to dispatch to"))),
    };

    return {
      team_id: teamId,
      task_id: body.task_id ?? null,
      strategy,
      task_kind: taskKind,
      decided_at: this.now(),
      locked_member_id: lockedId,
      recommended_member_id: recommended?.member_id ?? null,
      candidates: feasible,
      excluded,
      budget,
    };
  }

  /** 决策 → 可落到任务上的摘要（供 03b 使用）。 */
  recordForDecision(decision: DispatchDecision): DispatchRecord {
    const recommended =
      decision.recommended_member_id === null
        ? null
        : (decision.candidates.find((c) => c.member_id === decision.recommended_member_id) ?? null);
    if (recommended) {
      return {
        strategy: decision.strategy,
        decided_at: decision.decided_at,
        member_id: recommended.member_id,
        score: recommended.score ?? null,
        reason_summary: recommended.reasons.join("；"),
        blockers: [],
      };
    }
    const firstExcluded = decision.excluded[0];
    return {
      strategy: decision.strategy,
      decided_at: decision.decided_at,
      member_id: decision.recommended_member_id,
      score: null,
      reason_summary:
        firstExcluded?.blockers.map((b) => b.message).join("；") ||
        decision.budget.reason ||
        localized(loc("没有可派单的候选成员", "There's no candidate member to dispatch to")),
      blockers:
        firstExcluded?.blockers ?? [
          { code: "no_candidate", message: decision.budget.reason ?? localized(loc("没有可派单的候选成员", "There's no candidate member to dispatch to")) },
        ],
    };
  }

  // ───────────────────────── M4-BE-03b：自动派单 / 重派交接 ─────────────────────────

  /** 取任务并校验归属；不存在或跨团队 → 404 TEAM_TASK_NOT_FOUND。 */
  private requireTaskRow(teamId: string, taskId: string): TeamTaskRow {
    const task = this.store.getTeamTask(taskId);
    if (!task || task.team_id !== teamId) {
      throw new HttpError(
        ERROR_CODES.TEAM_TASK_NOT_FOUND,
        loc("任务不存在", "Task doesn't exist"),
        loc("检查 task id 与所属团队", "Check the task id and which team it belongs to"),
        { task_id: taskId },
      );
    }
    return task;
  }

  /**
   * 已落库的派单摘要与新摘要是否等价（忽略 decided_at，避免每 tick 重复发事件）。
   */
  private sameRecord(existingJson: string | null | undefined, next: DispatchRecord): boolean {
    if (typeof existingJson !== "string") return false;
    try {
      const parsed: unknown = JSON.parse(existingJson);
      if (typeof parsed !== "object" || parsed === null) return false;
      const prev = parsed as Partial<DispatchRecord>;
      return (
        prev.strategy === next.strategy &&
        prev.member_id === next.member_id &&
        (prev.score ?? null) === (next.score ?? null) &&
        prev.reason_summary === next.reason_summary &&
        JSON.stringify(prev.blockers ?? []) === JSON.stringify(next.blockers)
      );
    } catch {
      return false;
    }
  }

  /**
   * 自动派单：仅处理「未指派」的 ready 任务；已指派/锁定任务不做任何改动。
   * 无候选时只更新 dispatch_json 并发 dispatch.blocked，摘要不变则不重复发事件。
   */
  async assignTask(
    teamId: string,
    taskId: string,
    opts?: { strategy?: DispatchStrategy },
  ): Promise<{
    assigned: boolean;
    task: TeamTask;
    decision: DispatchDecision | null;
    record: DispatchRecord | null;
  }> {
    this.requireTeam(teamId);
    const task = this.requireTaskRow(teamId, taskId);
    if (task.assignee_member_id !== null) {
      return { assigned: false, task: taskView(task), decision: null, record: null };
    }

    const decision = await this.recommend({
      team_id: teamId,
      task_id: taskId,
      strategy: opts?.strategy,
      task_kind: task.title,
    });
    const record = this.recordForDecision(decision);
    const now = this.now();

    if (decision.recommended_member_id !== null) {
      this.store.updateTeamTask(taskId, {
        assignee_member_id: decision.recommended_member_id,
        dispatch_json: JSON.stringify(record),
        updated_at: now,
      });
      const latest = this.store.getTeamTask(taskId) ?? task;
      this.service?.emitEvent(teamId, "task.updated", { task: taskView(latest) });
      this.service?.emitEvent(teamId, "dispatch.assigned", {
        task_id: taskId,
        task: taskView(latest),
        member_id: decision.recommended_member_id,
        strategy: decision.strategy,
        score: decision.candidates[0]?.score ?? null,
        record,
      });
      return { assigned: true, task: taskView(latest), decision, record };
    }

    if (this.sameRecord(task.dispatch_json, record)) {
      return { assigned: false, task: taskView(task), decision, record };
    }
    this.store.updateTeamTask(taskId, { dispatch_json: JSON.stringify(record), updated_at: now });
    const latest = this.store.getTeamTask(taskId) ?? task;
    this.service?.emitEvent(teamId, "dispatch.blocked", {
      task_id: taskId,
      task: taskView(latest),
      strategy: decision.strategy,
      blockers: record.blockers,
      record,
    });
    return { assigned: false, task: taskView(latest), decision, record };
  }

  /**
   * 重派 / 交接：member_id 指定成员（manual 摘要）或 auto=true 重新走推荐；
   * failed / review 会按依赖回算为 ready / blocked 并清空 ended_at。
   */
  async reassignTask(
    teamId: string,
    taskId: string,
    body: ReassignTeamTaskBody,
  ): Promise<{ task: TeamTask; decision: DispatchDecision | null }> {
    this.requireTeam(teamId);
    const task = this.requireTaskRow(teamId, taskId);
    const from = task.status;
    if (!["ready", "blocked", "failed", "review", "waiting"].includes(from)) {
      throw new HttpError(
        ERROR_CODES.DISPATCH_INVALID_STATE,
        loc(`任务当前为 ${task.status}，不能重派`, `The task is currently ${task.status} and can't be reassigned`),
        loc("仅 ready/blocked/failed/review/waiting 可重派", "Only ready/blocked/failed/review/waiting tasks can be reassigned"),
      );
    }

    const now = this.now();
    let record: DispatchRecord;
    let decision: DispatchDecision | null = null;
    let assignee: string | null;
    let autoDispatch: number;

    if (body.member_id !== undefined && body.member_id !== null) {
      const member = this.store.getTeamMember(body.member_id);
      if (!member || member.team_id !== teamId) {
        throw new HttpError(
          ERROR_CODES.TEAM_MEMBER_NOT_FOUND,
          loc("成员不存在", "Member doesn't exist"),
          loc("检查 member id 与所属团队", "Check the member id and which team they belong to"),
          { member_id: body.member_id },
        );
      }
      record = {
        strategy: body.strategy ?? "manual",
        decided_at: now,
        member_id: member.id,
        score: null,
        reason_summary: localized(loc(`用户重派给 ${member.name}`, `You reassigned it to ${member.name}`)),
        blockers: [],
      };
      assignee = member.id;
      autoDispatch = 0;
    } else {
      // 重派不能被「当前指派成员」锁定：不传 task_id，只用标题做 task_kind。
      decision = await this.recommend({
        team_id: teamId,
        strategy: body.strategy,
        task_kind: task.title,
      });
      record = this.recordForDecision(decision);
      assignee = decision.recommended_member_id;
      autoDispatch = 1;
    }

    let nextStatus = from as TeamTaskStatus;
    if (from === "failed" || from === "review" || from === "waiting") {
      const statusById: Record<string, TeamTaskStatus> = {};
      for (const t of this.store.listTeamTasks(teamId)) {
        statusById[t.id] = t.status as TeamTaskStatus;
      }
      const derived = deriveInitialStatus(taskView(task).depends_on, statusById);
      nextStatus = derived === "blocked" ? "blocked" : "ready";
    }

    // B4-5：重派必须给新 attempt。以前只改状态，attempt 上限早用尽了，
    // worker 永远不启动——界面上的重新派单就是个死按钮。条件 UPDATE
    // 带上读到的状态，并发改动不被盖掉。
    const consumed = consumedAttempts(this.store.listTeamAttempts(taskId));
    const ok = this.store.transitionTeamTask(taskId, [from], {
      assignee_member_id: assignee,
      auto_dispatch: autoDispatch,
      dispatch_json: JSON.stringify(record),
      status: nextStatus,
      attempt_count: consumed,
      max_attempts:
        from === "failed" || from === "review" ? Math.max(task.max_attempts, consumed + 1) : task.max_attempts,
      status_reason: nextStatus === from ? (task.status_reason ?? null) : localized(loc("重新派单", "Dispatch again")),
      ended_at: nextStatus === from ? task.ended_at : null,
      updated_at: now,
    });
    if (!ok) {
      throw new HttpError(ERROR_CODES.DISPATCH_INVALID_STATE, loc("任务状态刚被别人改了", "The task's status was just changed by someone else"), loc("刷新后重试", "Refresh and try again"));
    }
    const latest = this.store.getTeamTask(taskId) ?? task;

    if (nextStatus !== from) {
      this.service?.emitEvent(teamId, "task.status", { task: taskView(latest), from, to: nextStatus });
    }
    this.service?.emitEvent(teamId, "task.updated", { task: taskView(latest) });
    this.service?.emitEvent(teamId, "dispatch.reassigned", {
      task_id: taskId,
      task: taskView(latest),
      previous_assignee_member_id: task.assignee_member_id,
      member_id: assignee,
      auto: body.auto === true,
      strategy: record.strategy,
      decision,
    });
    return { task: taskView(latest), decision };
  }
}
