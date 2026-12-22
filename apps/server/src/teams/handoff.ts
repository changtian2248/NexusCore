/**
 * B6 交接包标准信封（NEW-012）：一个信封走全部接力场景。
 *
 * 下游任务、换成员、换 Harness、验收返工、会话续不上的重开，
 * 拿到的都是这一种东西——以前依赖 DAG 只排顺序不传信息，
 * 下游提示词里只有一句截断的 result_summary，成员们蒙着眼接力。
 *
 * 分工写死在结构里：facts 程序填（变更文件、分支、commit、验收
 * 真输出、产物、基线），judgment 模型填（结论、未决问题、下一步、
 * 约束），每边标来源。模型没结构化提交时 judgment.summary 就是
 * null、source 是 missing，程序不拿轮次文本截一段冒充它的结论；
 * 原文单独放 model_text 并标明那是未结构化的轮次文本。
 *
 * 跨 Harness 明说是交接：信封带 from/to 的执行器，渲染时写清
 * 「你没有它的原生上下文」。使命跨周期和派生 lead 的接线在
 * B11/B12，信封和表先共用，docs/TEAM_B67.md 里如实标了。
 */
import { randomUUID } from "node:crypto";
import type { Store, TeamTaskRow } from "../db.js";
import type { GateResult } from "./acceptance.js";

export type HandoffReason =
  | "task_completed"
  | "acceptance_rework"
  | "member_replaced"
  | "task_reassigned"
  | "native_session_lost"
  | "manual";

export interface HandoffEnvelope {
  version: 1;
  id: string;
  reason: HandoffReason | string;
  created_at: string;
  task: { id: string; title: string; goal: string; acceptance: string | null } | null;
  from: { member_id: string | null; name: string | null; harness_id: string | null };
  to: { member_id: string | null; name: string | null; harness_id: string | null };
  facts: {
    source: "program";
    status: string | null;
    changed_files: string[];
    branch: string | null;
    commit_sha: string | null;
    merge_commit_sha: string | null;
    isolation: { id: string; mode: string; status: string; main_workspace: string } | null;
    baseline: Record<string, unknown> | null;
    acceptance: {
      verdict: string;
      tier: string;
      reason: string;
      runs: Array<{ label: string; kind: string; status: string; exit_code: number | null; run_id: string }>;
    } | null;
    artifacts: Array<{ kind: string; ref: string; label?: string }>;
    attempt_count: number;
    rework_count: number;
  };
  judgment: {
    source: "model" | "missing" | "user_edited";
    summary: string | null;
    details: string | null;
    open_questions: string[];
    next_steps: string[];
    constraints: string[];
  };
  /** 没结构化提交时的轮次原文（有界）。有提交就是 null，不重复塞。 */
  model_text: string | null;
}

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export interface BuildHandoffInput {
  store: Store;
  teamId: string;
  task: TeamTaskRow;
  reason: HandoffReason;
  attemptId?: string | null;
  fromMemberId?: string | null;
  toMemberId?: string | null;
  gate?: GateResult | null;
  modelText?: string;
  now?: () => string;
}

export function buildAndStoreHandoff(input: BuildHandoffInput): HandoffEnvelope {
  const { store, task } = input;
  const now = input.now ?? (() => new Date().toISOString());
  const createdAt = now();
  const memberOf = (id: string | null | undefined) => {
    const row = id ? store.getTeamMember(id) : undefined;
    return { member_id: id ?? null, name: row?.name ?? null, harness_id: row?.harness_id ?? null };
  };
  const isolations = store.listTaskIsolations(task.id);
  const isolation = isolations[isolations.length - 1];
  const changed = (parseJson(isolation?.changed_files_json) as string[] | null) ?? input.gate?.changed_files ?? [];
  const result = parseJson(task.result_json) as Record<string, unknown> | null;
  const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
  const list = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  const summary = str(result?.["summary"]);
  const artifacts = (parseJson(task.artifacts_json) as HandoffEnvelope["facts"]["artifacts"] | null) ?? [];
  const envelope: HandoffEnvelope = {
    version: 1,
    id: randomUUID(),
    reason: input.reason,
    created_at: createdAt,
    task: { id: task.id, title: task.title, goal: task.description, acceptance: task.acceptance },
    from: memberOf(input.fromMemberId ?? task.assignee_member_id),
    to: memberOf(input.toMemberId),
    facts: {
      source: "program",
      status: task.status,
      changed_files: changed,
      branch: isolation?.branch ?? null,
      commit_sha: isolation?.commit_sha ?? null,
      merge_commit_sha: isolation?.merge_commit_sha ?? null,
      isolation: isolation
        ? { id: isolation.id, mode: isolation.mode, status: isolation.status, main_workspace: isolation.main_workspace }
        : null,
      baseline: parseJson(isolation?.baseline_json) as Record<string, unknown> | null,
      acceptance: input.gate
        ? {
            verdict: input.gate.verdict,
            tier: input.gate.tier,
            reason: input.gate.reason,
            runs: input.gate.runs.map((r) => ({
              label: r.label, kind: r.check_kind, status: r.status,
              exit_code: r.exit_code, run_id: r.id,
            })),
          }
        : ((parseJson(task.gate_json) as { verdict?: string; tier?: string; reason?: string } | null)
            ? {
                verdict: (parseJson(task.gate_json) as { verdict: string }).verdict,
                tier: (parseJson(task.gate_json) as { tier: string }).tier,
                reason: (parseJson(task.gate_json) as { reason: string }).reason,
                runs: [],
              }
            : null),
      artifacts: Array.isArray(artifacts) ? artifacts : [],
      attempt_count: store.listTeamAttempts(task.id).length,
      rework_count: task.rework_count ?? 0,
    },
    judgment: {
      source: summary !== null ? "model" : "missing",
      summary,
      details: str(result?.["details"]),
      open_questions: list(result?.["open_questions"]),
      next_steps: list(result?.["next_steps"]),
      constraints: list(result?.["constraints"]),
    },
    model_text: summary === null && (input.modelText ?? "").trim() !== ""
      ? (input.modelText as string).slice(0, 6000)
      : null,
  };
  store.db
    .prepare(
      `INSERT INTO team_handoffs (id, team_id, task_id, attempt_id, reason, from_member_id, to_member_id, envelope_json, archived, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(
      envelope.id, input.teamId, task.id, input.attemptId ?? null, input.reason,
      envelope.from.member_id, envelope.to.member_id, JSON.stringify(envelope),
      createdAt, createdAt,
    );
  store.updateTeamTask(task.id, { handoff_id: envelope.id, updated_at: createdAt });
  return envelope;
}

export function getHandoff(store: Store, id: string): (HandoffEnvelope & { archived: boolean }) | null {
  const row = store.db.prepare("SELECT * FROM team_handoffs WHERE id = ?").get(id) as
    | Record<string, unknown> | undefined;
  if (row === undefined) return null;
  const envelope = parseJson(row["envelope_json"] as string) as HandoffEnvelope | null;
  return envelope === null ? null : { ...envelope, archived: row["archived"] === 1 };
}

export function listHandoffs(store: Store, taskId: string): Array<HandoffEnvelope & { archived: boolean }> {
  const rows = store.db
    .prepare("SELECT * FROM team_handoffs WHERE task_id = ? ORDER BY created_at ASC, rowid ASC")
    .all(taskId) as unknown as Array<Record<string, unknown>>;
  return rows.flatMap((row) => {
    const envelope = parseJson(row["envelope_json"] as string) as HandoffEnvelope | null;
    return envelope === null ? [] : [{ ...envelope, archived: row["archived"] === 1 }];
  });
}

export function latestHandoff(store: Store, taskId: string): HandoffEnvelope | null {
  const all = listHandoffs(store, taskId).filter((h) => !h.archived);
  return all[all.length - 1] ?? null;
}

/** 判断部分可编辑、存档；事实部分改不动（程序的账不给人改）。 */
export function patchHandoff(
  store: Store,
  id: string,
  patch: { summary?: string | null; open_questions?: string[]; next_steps?: string[]; constraints?: string[]; archived?: boolean },
  now: () => string = () => new Date().toISOString(),
): (HandoffEnvelope & { archived: boolean }) | null {
  const current = getHandoff(store, id);
  if (current === null) return null;
  const { archived: _archived, ...envelope } = current;
  let edited = false;
  if (patch.summary !== undefined) { envelope.judgment.summary = patch.summary; edited = true; }
  if (patch.open_questions !== undefined) { envelope.judgment.open_questions = patch.open_questions; edited = true; }
  if (patch.next_steps !== undefined) { envelope.judgment.next_steps = patch.next_steps; edited = true; }
  if (patch.constraints !== undefined) { envelope.judgment.constraints = patch.constraints; edited = true; }
  if (edited) envelope.judgment.source = "user_edited";
  store.db
    .prepare("UPDATE team_handoffs SET envelope_json = ?, archived = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(envelope), patch.archived === undefined ? (current.archived ? 1 : 0) : patch.archived ? 1 : 0, now(), id);
  return getHandoff(store, id);
}

const REASON_LABEL: Record<string, string> = {
  task_completed: "前置任务完成",
  acceptance_rework: "验收没过，返工",
  member_replaced: "成员被替换",
  task_reassigned: "任务改派",
  native_session_lost: "原生会话续不上",
  manual: "人工交接",
};

/** 渲染进提示词。事实和判断分开标，跨执行器明说是交接不是续接。 */
export function renderHandoff(envelope: HandoffEnvelope, opts: { heading?: string } = {}): string[] {
  const lines: string[] = [
    opts.heading ?? `交接包（${REASON_LABEL[envelope.reason] ?? envelope.reason}，handoff_id=${envelope.id}）：`,
  ];
  if (envelope.task) lines.push(`- 目标：「${envelope.task.title}」${envelope.task.goal.slice(0, 600)}`);
  if (envelope.from.harness_id && envelope.to.harness_id && envelope.from.harness_id !== envelope.to.harness_id) {
    lines.push(`- 这是跨执行器的交接（${envelope.from.harness_id} → ${envelope.to.harness_id}），不是原生续接：你没有${envelope.from.name ?? "上一个人"}的上下文，下面就是全部家当，拿不准就发消息问。`);
  } else if (envelope.from.name) {
    lines.push(`- 上一手是 ${envelope.from.name}${envelope.from.harness_id ? `（${envelope.from.harness_id}）` : ""}。`);
  }
  const f = envelope.facts;
  lines.push("- 程序核实的事实：");
  if (f.status) lines.push(`  - 任务状态 ${f.status}，尝试 ${f.attempt_count} 次，返工 ${f.rework_count} 次`);
  lines.push(f.changed_files.length > 0
    ? `  - 变更文件：${f.changed_files.join("、")}`
    : "  - 没有文件变更");
  if (f.branch) lines.push(`  - 分支 ${f.branch}${f.commit_sha ? `，commit ${f.commit_sha.slice(0, 12)}` : ""}${f.merge_commit_sha ? `，已合并（merge ${f.merge_commit_sha.slice(0, 12)}）` : ""}`);
  if (f.isolation) lines.push(`  - 隔离 ${f.isolation.mode}/${f.isolation.status}，主工作区 ${f.isolation.main_workspace || "（无）"}`);
  if (f.acceptance) {
    lines.push(`  - 验收（${f.acceptance.tier === "checks" ? "程序检查" : "轻门"}）：${f.acceptance.reason}`);
    for (const run of f.acceptance.runs) {
      lines.push(`    - [${run.status === "passed" ? "过" : "没过"}] ${run.label}${run.exit_code !== null ? `（退出码 ${run.exit_code}）` : ""}`);
    }
  }
  for (const artifact of f.artifacts) {
    lines.push(`  - 产物 ${artifact.kind}: ${artifact.ref}${artifact.label ? `（${artifact.label}）` : ""}`);
  }
  const j = envelope.judgment;
  if (
    j.summary !== null ||
    j.details !== null ||
    j.open_questions.length > 0 ||
    j.next_steps.length > 0 ||
    j.constraints.length > 0
  ) {
    lines.push(`- ${j.source === "user_edited" ? "用户改过的判断" : "上一手的判断"}（不是程序核实的）：`);
    if (j.summary) lines.push(`  - 结论：${j.summary}`);
    if (j.details) lines.push(`  - 细节：${j.details.slice(0, 1500)}`);
    for (const q of j.open_questions) lines.push(`  - 未决：${q}`);
    for (const n of j.next_steps) lines.push(`  - 下一步：${n}`);
    for (const c of j.constraints) lines.push(`  - 约束：${c}`);
  } else if (envelope.model_text) {
    lines.push("- 上一手没结构化提交，这是它那一轮的原文（未核实）：", envelope.model_text.slice(0, 2000));
  }
  return lines;
}
