// CT6-BE-03：使命洞察服务（docs/CT_DESIGN.md §13、任务工单 CT6-BE-03）。
// 汇总单个使命的周期/任务/预算/记忆条目/审查/待决策计数与最近完成周期摘要（只读）。
import { missionInsightsSchema, type MissionInsights } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import type { MemoryService } from "../memory/service.js";
import type { MissionBudgetService } from "./budget.js";
import type { MissionService } from "./service.js";

/** InsightsService 构造选项。 */
export interface InsightsServiceOptions {
  store: Store;
  missions: MissionService;
  budget: MissionBudgetService;
  memory: MemoryService;
  now?: () => string;
}

export class InsightsService {
  private readonly store: Store;
  private readonly missions: MissionService;
  private readonly budget: MissionBudgetService;
  private readonly memory: MemoryService;
  private readonly now: () => string;

  constructor(options: InsightsServiceOptions) {
    this.store = options.store;
    this.missions = options.missions;
    this.budget = options.budget;
    this.memory = options.memory;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** 读取使命洞察；使命不存在 → 404 MISSION_NOT_FOUND。 */
  get(missionId: string): MissionInsights {
    const mission = this.missions.requireMissionRow(missionId);

    // 周期：total 计全部状态，分项按 status 精确计数。
    const cycles = this.store.listMissionCycles(missionId);
    const cycleCounts = {
      total: cycles.length,
      completed: 0,
      failed: 0,
      cancelled: 0,
      interrupted: 0,
      running: 0,
    };
    for (const cycle of cycles) {
      if (cycle.status === "completed") cycleCounts.completed += 1;
      else if (cycle.status === "failed") cycleCounts.failed += 1;
      else if (cycle.status === "cancelled") cycleCounts.cancelled += 1;
      else if (cycle.status === "interrupted") cycleCounts.interrupted += 1;
      else if (cycle.status === "running") cycleCounts.running += 1;
    }

    // 团队任务：使命未关联团队时为 0；只计列出的分项，其余归 total。
    const tasks =
      mission.team_id !== null && mission.team_id !== ""
        ? this.store.listTeamTasks(mission.team_id)
        : [];
    const taskCounts = {
      total: tasks.length,
      succeeded: 0,
      failed: 0,
      running: 0,
      ready: 0,
      blocked: 0,
    };
    for (const task of tasks) {
      if (task.status === "succeeded") taskCounts.succeeded += 1;
      else if (task.status === "failed") taskCounts.failed += 1;
      else if (task.status === "running") taskCounts.running += 1;
      else if (task.status === "ready") taskCounts.ready += 1;
      else if (task.status === "blocked") taskCounts.blocked += 1;
    }

    // 预算视图字段快照。
    const b = this.budget.getView(missionId);
    const budget = {
      used_tokens: b.used_tokens,
      reserved_tokens: b.reserved_tokens,
      unknown_usage_tokens: b.unknown_usage_tokens,
      hard_limit_tokens: b.hard_limit_tokens,
      available_tokens: b.available_tokens,
    };

    // 使命作用域记忆条目数（scope 不存在/空 → 0）。
    const memoryEntriesCount = this.memory.store.listMemoryEntries(
      `scope_mission_${missionId}`,
    ).length;

    // 审查运行与发现项。
    const reviewRuns = this.store.listReviewRuns(missionId);
    let reviewFindingsCount = 0;
    for (const run of reviewRuns) {
      reviewFindingsCount += this.store.listReviewFindings(run.id).length;
    }

    // 待处理决策数。
    const pendingDecisionsCount = this.store.listDecisions(missionId, { status: "pending" }).length;

    // 最近一条 completed 且 summary 非空的周期摘要（cycle_no 最大；同号按 ended_at 兜底）。
    let lastCycleSummary: string | null = null;
    let lastCycleNo = -1;
    let lastCycleEndedAt = "";
    for (const cycle of cycles) {
      if (cycle.status !== "completed") continue;
      if (cycle.summary === null || cycle.summary.trim() === "") continue;
      const cycleNo = Number(cycle.cycle_no);
      const endedAt = cycle.ended_at ?? "";
      if (
        lastCycleSummary === null ||
        cycleNo > lastCycleNo ||
        (cycleNo === lastCycleNo && endedAt >= lastCycleEndedAt)
      ) {
        lastCycleSummary = cycle.summary;
        lastCycleNo = cycleNo;
        lastCycleEndedAt = endedAt;
      }
    }

    return missionInsightsSchema.parse({
      mission_id: missionId,
      generated_at: this.now(),
      cycles: cycleCounts,
      tasks: taskCounts,
      budget,
      memory_entries_count: memoryEntriesCount,
      review_runs_count: reviewRuns.length,
      review_findings_count: reviewFindingsCount,
      pending_decisions_count: pendingDecisionsCount,
      last_cycle_summary: lastCycleSummary,
    });
  }
}
