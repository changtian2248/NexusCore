/**
 * B12 周期输入：lead 终于看得见自己派的活干成什么样。
 *
 * 以前主 Agent 唯一历史是自己上次写的摘要加 800 token 记忆索引，
 * 待处理决策只剩标题——用户带条件批准，条件在下一周期根本不存在。
 * 这里把反馈回路缺的那一段补上：任务状态和结构化结果、成员回复、
 * 审查发现、用户决定全文（含条件和拒绝记录）、用户中途反馈和手动
 * 投喂、预算真实消耗（含团队，按账本收据拆）、最近周期和空转账。
 *
 * 全部从服务端自己的表拼，模型自报的数字不进输入。截断都明说截了
 * 多少，正文靠 nexus_memory.search/read 按需读——规划回合有工具，
 * 结构化计划是产物不是唯一动作（B12-4）。
 */
import type { MissionContract } from "@nexuscore/contracts";
import type { MissionCycleRow, MissionRow, Store } from "../db.js";

export interface CycleInput {
  /** 拼好的提示词段落（不含契约和输出要求，那两段归 executor）。 */
  sections: string[];
  /** 本周期递给 lead 的反馈 id；计划真应用后才标消费，失败下轮还递。 */
  feedbackIds: string[];
  /** 连着几个已完成周期没实质进展（本周期之前）。 */
  emptyStreak: number;
  /** 上一已完成周期的 outcome（replan/maintain 这轮输入要真不同）。 */
  lastOutcome: string | null;
  /** 未处置审查发现数（摘要和盲审节奏用）。 */
  unreviewedFindings: number;
}

function clip(text: string | null | undefined, max: number): string {
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max)}…（截断，原文 ${text.length} 字）` : text;
}

function parseJson(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** 已完成周期的空转账：checkpoint 里 assessed 阶段记了 substantive。 */
export function emptyStreakOf(cycles: MissionCycleRow[]): { streak: number; lastOutcome: string | null } {
  let streak = 0;
  let lastOutcome: string | null = null;
  for (let i = cycles.length - 1; i >= 0; i -= 1) {
    const cp = parseJson(cycles[i]!.checkpoint_json);
    if (lastOutcome === null && typeof cp?.["outcome"] === "string") lastOutcome = cp["outcome"];
    // B12 之前的周期没记 substantive：不猜，账从有记录的开始算。
    if (cp === null || typeof cp["substantive"] !== "boolean") break;
    if (cp["substantive"] === true) break;
    streak += 1;
  }
  return { streak, lastOutcome };
}

export function buildCycleInput(
  store: Store,
  mission: MissionRow,
  contract: MissionContract,
  cycle: MissionCycleRow,
): CycleInput {
  const sections: string[] = [];
  const completed = store
    .listMissionCycles(mission.id)
    .filter((row) => row.status === "completed" && row.id !== cycle.id);
  const { streak, lastOutcome } = emptyStreakOf(completed);
  const prevCycle = completed[completed.length - 1];
  const lastBoundaryAt = prevCycle?.ended_at ?? prevCycle?.started_at ?? null;
  const isNew = (iso: string | null | undefined): boolean =>
    lastBoundaryAt === null || (iso !== null && iso !== undefined && iso > lastBoundaryAt);

  // ── 模式：replan/maintain 不是标签，输入真不同（B12-3） ──
  if (lastOutcome === "replan") {
    sections.push(
      "## 本周期模式：重新规划（上一周期判定落后）",
      "不要沿着旧计划再派一遍同样的活。先看下面失败/卡住的任务为什么没成，在计划里写清换了什么打法（alternatives 至少给一个被否掉的方案和理由），再派新任务。",
    );
  } else if (lastOutcome === "maintain") {
    sections.push(
      "## 本周期模式：维护（目标已达成并核过指标）",
      "只查指标有没有回退、有没有新反馈要处理。没有回退就交空任务计划并在摘要里明说「无回退，继续休眠」——维护期硬派活是烧钱，不是勤奋。",
    );
  }
  if (streak > 0) {
    sections.push(
      `## 空转账：连着 ${streak} 个周期没实质进展`,
      "没收益就睡是正确结果之一。这轮要么拿出真推进（任务/决策/记忆），要么在摘要里明说为什么现在没什么值得做的、建议睡多久。系统已经按空转次数降频，别为了显得忙而派凑数任务。",
    );
  }

  // ── 任务状态和结构化结果 ──
  const teamId = mission.team_id;
  if (teamId) {
    const members = store.listTeamMembers(teamId);
    const nameOf = new Map(members.map((m) => [m.id, m.name]));
    const tasks = store.listTeamTasks(teamId);
    const recent = tasks.slice(-40);
    sections.push(`## 任务状态与结果（共 ${tasks.length} 个${tasks.length > recent.length ? `，只列最近 ${recent.length} 个` : ""}）`);
    if (recent.length === 0) sections.push("（还没有任务）");
    for (const task of recent) {
      const result = parseJson(task.result_json);
      const lines = [
        `- [${task.status}] ${task.title}（id=${task.id}，负责人=${task.assignee_member_id ? nameOf.get(task.assignee_member_id) ?? task.assignee_member_id : "未派"}${task.budget_tokens ? `，配额=${task.budget_tokens}` : ""}${isNew(task.updated_at) ? "，本周期有变化" : ""}）`,
      ];
      if (task.result_summary) lines.push(`  结果：${clip(task.result_summary, 600)}`);
      if (result !== null) lines.push(`  结构化提交：${clip(JSON.stringify(result), 800)}`);
      if (task.status_reason) lines.push(`  状态原因：${clip(task.status_reason, 300)}`);
      if (task.gate_json) lines.push(`  程序验收：${clip(task.gate_json, 400)}`);
      if ((task.rework_count ?? 0) > 0) lines.push(`  返工 ${task.rework_count} 次`);
      sections.push(lines.join("\n"));
    }

    // ── 成员回复（广播 + 给 lead 的私信；成员之间的私信不偷看） ──
    const leadMember = members.find((m) => m.role === "lead");
    const messages = store
      .listTeamMessages(teamId)
      .filter((m) => m.kind === "broadcast" || (leadMember !== undefined && (m as { to_member_id?: string | null }).to_member_id === leadMember.id))
      .slice(-20);
    sections.push(`## 成员回复（广播和给你的私信，最近 ${messages.length} 条）`);
    if (messages.length === 0) sections.push("（无）");
    for (const message of messages) {
      const from = (message as { sender_kind?: string }).sender_kind === "user"
        ? "用户"
        : nameOf.get(message.from_member_id) ?? message.from_member_id;
      sections.push(`- ${from}（${message.created_at}${isNew(message.created_at) ? "，新" : ""}）：${clip(message.body, 600)}`);
    }
  } else {
    sections.push("## 任务状态与结果", "（团队还没建；这轮可以在计划里建成员并派活）");
  }

  // ── 审查发现：报告先落盘，这里真进上下文讨论处置（S2-12） ──
  const allRuns = store.listReviewRuns(mission.id);
  const runs = allRuns.slice(-3);
  const olderRuns = allRuns.slice(0, Math.max(0, allRuns.length - 3));
  let unreviewed = 0;
  let olderUnreviewed = 0;
  for (const run of olderRuns) {
    for (const finding of store.listReviewFindings(run.id)) {
      if (finding.disposition === "unreviewed") olderUnreviewed += 1;
    }
  }
  unreviewed += olderUnreviewed;
  const reviewLines: string[] = [];
  if (olderUnreviewed > 0) {
    reviewLines.push(`- （更早的 ${olderRuns.length} 次审查里还有 ${olderUnreviewed} 条未处置发现，未逐条展开）`);
  }
  for (const run of runs) {
    const isolation = parseJson(run.isolation_json);
    reviewLines.push(
      `- 审查 ${run.id}（${run.status}，${isolation?.["independent"] === true ? "独立审查" : "普通复核，非独立"}，${run.harness_id}）：${clip(run.report_summary, 400) || "（无摘要）"}`,
    );
    for (const finding of store.listReviewFindings(run.id)) {
      if (finding.disposition === "unreviewed") unreviewed += 1;
      reviewLines.push(
        `  - [${finding.severity}/${finding.disposition}] ${finding.title}：${clip(finding.observation, 400)}${finding.evidence ? ` 证据：${clip(finding.evidence, 300)}` : ""}${finding.suggestion ? ` 建议：${clip(finding.suggestion, 300)}` : ""}`,
      );
    }
  }
  sections.push("## 审查发现（未处置的要在这轮计划里回应：采纳就派任务，不采纳在 dissent 里说理由）");
  sections.push(reviewLines.length > 0 ? reviewLines.join("\n") : "（还没跑过审查）");

  // ── 用户决定全文：条件、拒绝、修改都在（回流的命） ──
  const decisions = store.listDecisions(mission.id).slice(-20);
  sections.push("## 用户决定（全文；被拒绝过的事没有新证据不许再提）");
  if (decisions.length === 0) sections.push("（无）");
  for (const decision of decisions) {
    const responses = store.listDecisionResponses(decision.id);
    const lines = [
      `- [${decision.status}] ${decision.title}（${decision.kind}，id=${decision.id}）`,
      ...(decision.background ? [`  背景：${clip(decision.background, 400)}`] : []),
    ];
    for (const response of responses) {
      lines.push(
        `  用户回复：${response.response}${response.option_id ? `，选了 ${response.option_id}` : ""}${response.conditions ? `，条件：${clip(response.conditions, 600)}` : ""}（${response.created_at}）`,
      );
    }
    if (decision.status === "pending") lines.push("  还在等用户；它拦住的活先放着，无关的活继续。沉默不等于同意。");
    sections.push(lines.join("\n"));
  }

  // ── 团队/策略审批结果回流（C2）：批了什么、拒了什么、还在等什么。
  // 以前 lead 只看得到决策标题，自己被拦下的任务/成员/记忆批没批
  // 根本不知道，只能瞎猜或者原样再提一遍。
  if (teamId) {
    const approvals = store.db
      .prepare(
        "SELECT id, kind, status, reason, result_json, created_at, resolved_at FROM team_approvals WHERE team_id = ? ORDER BY created_at DESC LIMIT 20",
      )
      .all(teamId) as unknown as Array<Record<string, unknown>>;
    sections.push("## 审批结果（你被策略拦下的动作；被拒绝的没有新证据不许原样再提）");
    if (approvals.length === 0) sections.push("（无）");
    for (const a of approvals.reverse()) {
      const lines = [`- [${String(a["status"])}] ${String(a["kind"])}：${clip(String(a["reason"] ?? ""), 400)}`];
      if (a["status"] === "approved" && a["result_json"]) lines.push(`  已真执行：${clip(String(a["result_json"]), 400)}`);
      if (a["status"] === "rejected") lines.push("  用户拒绝了。换打法，别原样再提；确有新证据要在计划里明说新在哪。");
      if (a["status"] === "pending") lines.push("  还在等用户；它拦住的活先放着，无关的继续。沉默不等于同意。");
      sections.push(lines.join("\n"));
    }
  }

  // ── 用户反馈和手动投喂（MIS-17/22 最小版） ──
  const feedback = store.listFeedbackItems(mission.id, { status: "new" }).slice(0, 30);
  sections.push(`## 新反馈（${feedback.length} 条；处理了就在任务 feedback_ids 里标，没处理的在摘要里说为什么）`);
  if (feedback.length === 0) sections.push("（无）");
  for (const item of feedback) {
    sections.push(`- [${item.source === "user" ? "用户中途说的" : "手动投喂"} id=${item.id}] ${clip(item.content, 1000)}`);
  }

  // ── 预算真实消耗：账本收据按入口拆，团队的也在 ──
  const receipts = store.db
    .prepare(
      `SELECT entry, COUNT(*) AS calls,
              SUM(CASE WHEN status='settled' THEN COALESCE(settled_tokens,0) ELSE 0 END) AS used,
              SUM(CASE WHEN status='reserved' THEN reserved_tokens ELSE 0 END) AS reserved
         FROM usage_receipts WHERE mission_id = ? AND status IN ('settled','reserved')
        GROUP BY entry ORDER BY used DESC`,
    )
    .all(mission.id) as unknown as Array<{ entry: string; calls: number; used: number; reserved: number }>;
  sections.push("## 预算真实消耗（账本收据，含团队任务和审查；不是你自报的）");
  sections.push(
    receipts.length === 0
      ? "（还没有调用记录）"
      : receipts.map((r) => `- ${r.entry}：${r.calls} 次调用，已结算 ${r.used} token，预留中 ${r.reserved}`).join("\n"),
  );

  // ── 最近周期 ──
  sections.push("## 最近周期摘要");
  const lastCycles = completed.slice(-5);
  sections.push(
    lastCycles.length === 0
      ? "（这是第一个周期）"
      : lastCycles.map((c) => `- #${c.cycle_no}：${clip(c.summary, 400) || "（无摘要）"}`).join("\n"),
  );

  // ── 策略和倾向：解释意味着什么，不只是枚举值（S2-06/13） ──
  sections.push("## 资源策略与行为倾向（这是行为要求，不是标签）");
  sections.push(
    contract.resource_strategy === "lean"
      ? "- 精益：推迟低优先级、合并同类工作、选足够胜任的低消耗组合。任务配额（budget_tokens）在周期额度内由你自由分配，但总和不许超过可用额度；预算吃紧时服务端会推迟低优先级任务并明说。探索任务（task_kind=exploration）精益策略不收。"
      : "- 极限探索：可以并行铺开、选最强组合；没活可干时可以派探索任务（task_kind=exploration，建知识/技能），但仍在硬上限内，探索也要写清预期收益。以输出 token 为目标不是收益——连着没实质进展照样降频。",
  );
  const tendency: Record<string, string> = {
    faithful_executor: "忠实执行：照契约干，但明显不合理之处必须在 dissent 里指出，不许闷头执行错的事。",
    independent_partner: "独立合伙人：主动提方案和替代方案，证据说话；被拒绝的动作不许换个说法再干。",
    critical_expert: "批判专家：先挑毛病再动手，dissent 是你的本职，不是冒犯。",
    creative_explorer: "创意探索：多给 alternatives，但每条都要能落到任务或决策，不许只发散不收口。",
  };
  sections.push(`- ${tendency[contract.behavior_tendency] ?? contract.behavior_tendency}`);
  if (contract.must_ask_user.length > 0) {
    sections.push(`- 必须等用户点头的事：${contract.must_ask_user.join("；")}。命中就写 decisions，不许先斩后奏。`);
  }
  if (contract.stop_conditions.length > 0) {
    sections.push(`- 停止/休眠条件：${contract.stop_conditions.join("；")}。命中就在摘要里明说并建议休眠时长。`);
  }

  return {
    sections,
    feedbackIds: feedback.map((item) => item.id),
    emptyStreak: streak,
    lastOutcome,
    unreviewedFindings: unreviewed,
  };
}
